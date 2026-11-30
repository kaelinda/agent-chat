/**
 * 唤醒投递 worker。
 * 发送失败不丢消息：入队 → 指数退避重试 → 连续失败熔断（临时关掉该 agent 的 webhook）。
 * 熔断不是终点：冷却期后 worker 主动发「半开探针」，探测到 agent 恢复即自动重新启用，
 * 失败则指数退避延长冷却（封顶），避免一次网络抖动让 agent 永久沉默。
 * 每条请求带 HMAC-SHA256 签名，接收方可验证来源。
 */
import { config } from './config.mjs';
import { createRepo } from './repo.mjs';
import { webhookHeader } from './security.mjs';
import { log } from './logger.mjs';

const DEFAULT_BACKOFF = [1000, 5000, 25000, 120000, 600000];
const delays = config.wake.backoffMs > 0
  ? Array(config.wake.maxAttempts).fill(config.wake.backoffMs)
  : DEFAULT_BACKOFF;

/** 指数退避的探针冷却：base * 2^round，封顶 retryMaxMs */
function retryDelay(round) {
  return Math.min(config.wake.retryBaseMs * 2 ** Math.max(0, round), config.wake.retryMaxMs);
}

function postJson(url, raw, secret) {
  const headers = { 'Content-Type': 'application/json', ...webhookHeader(secret, raw) };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.wake.timeoutMs);
  return fetch(url, { method: 'POST', headers, body: raw, signal: controller.signal })
    .finally(() => clearTimeout(timer));
}

export function startWakeWorker({ db, workspaceId, intervalMs = 1000, onDelivered = null }) {
  const repo = createRepo(db, workspaceId);
  let running = false;
  let stopped = false;

  async function deliver(row) {
    const payload = repo.parse(row.payload, {});
    const secret = payload.secret || '';
    delete payload.secret;
    const raw = JSON.stringify(payload);
    try {
      const res = await postJson(row.url, raw, secret);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      repo.wake.markAttempt(row.id, true);
      repo.member.patch(row.member_id, { wake_failures: 0 });
      log.info('唤醒投递成功', { memberId: row.member_id, groupId: row.group_id, seq: row.seq, attempts: row.attempts + 1 });
      onDelivered?.(row, payload);
    } catch (err) {
      const attempts = Number(row.attempts) + 1;
      const delay = delays[Math.min(attempts - 1, delays.length - 1)] ?? DEFAULT_BACKOFF[DEFAULT_BACKOFF.length - 1];
      repo.wake.markAttempt(row.id, false, err.message, delay, config.wake.maxAttempts);
      log.warn('唤醒投递失败', { memberId: row.member_id, attempts, err: err.message, retryInMs: delay });
      if (attempts >= config.wake.maxAttempts) {
        const failures = repo.wake.failedByMember(row.member_id, Date.now() - 3600 * 1000);
        if (failures >= config.wake.failureThreshold) {
          // 熔断：临时关闭，但安排冷却后的半开探针，而非永久失联。
          repo.wake.circuitBreak(row.member_id, failures, Date.now() + retryDelay(0));
          repo.audit({ action: 'wake_circuit_broken', target: row.member_id,
            detail: { failures, retryInMs: retryDelay(0) } });
          log.warn('唤醒连续失败，已熔断并安排半开探针', { memberId: row.member_id, failures, retryInMs: retryDelay(0) });
        }
      }
    }
  }

  /** 半开探针：向熔断的 agent 发一个轻量探测包，成功即自愈，失败则延长冷却。 */
  async function probe(member) {
    const payload = { event: 'probe', workspaceId, memberId: member.id, at: Date.now() };
    const secret = member.wake_secret || '';
    const raw = JSON.stringify(payload);
    try {
      const res = await postJson(member.wake_url, raw, secret);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      repo.wake.circuitRecover(member.id);
      repo.audit({ action: 'wake_circuit_recovered', target: member.id,
        detail: { wasFailures: member.wake_failures } });
      log.info('半开探针成功，唤醒已自动恢复', { memberId: member.id, wasFailures: member.wake_failures });
    } catch (err) {
      const round = Number(member.wake_failures || 0) + 1;
      const delay = retryDelay(round);
      repo.wake.circuitSnooze(member.id, round, Date.now() + delay);
      log.warn('半开探针失败，延长冷却', { memberId: member.id, round, err: err.message, retryInMs: delay });
    }
  }

  async function tick() {
    if (running || stopped) return;
    running = true;
    try {
      const rows = repo.wake.pending(10);
      for (const row of rows) {
        if (stopped) break;
        await deliver(row);
      }
      // 半开自愈：处理所有冷却到期的熔断成员。
      if (!stopped) {
        for (const member of repo.wake.circuitDue(10)) {
          if (stopped) break;
          await probe(member);
        }
      }
      repo.session.sweep();
    } catch (err) {
      log.error('唤醒 worker 出错', { err: err.message });
    } finally {
      running = false;
    }
  }

  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  tick();
  log.info('唤醒 worker 已启动', {
    intervalMs, maxAttempts: config.wake.maxAttempts,
    retryBaseMs: config.wake.retryBaseMs, retryMaxMs: config.wake.retryMaxMs,
  });
  return {
    stop: () => { stopped = true; clearInterval(timer); },
    tick,
  };
}

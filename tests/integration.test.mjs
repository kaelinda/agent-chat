import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { startServer, pairAgent, freePort, sleep, waitFor } from './helpers.mjs';
import { smtpSend } from '../lib/mailer.mjs';

// ---------- 唤醒投递：HMAC 签名 + 重试 + 熔断 ----------
let hook;
let hookPort;
let srv;
const received = [];
const failPaths = new Set(['/fail']); // 可动态切换，用于验证熔断后半开探针自愈

before(async () => {
  hookPort = await freePort();
  hook = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      received.push({ url: req.url, headers: req.headers, raw });
      const fail = failPaths.has(req.url);
      res.writeHead(fail ? 500 : 200);
      res.end(fail ? 'boom' : 'ok');
    });
  });
  await new Promise((r) => hook.listen(hookPort, '127.0.0.1', r));
  srv = await startServer({
    AGENT_CHAT_WAKE: '1',
    AGENT_CHAT_WAKE_INTERVAL: '100',
    AGENT_CHAT_WAKE_BACKOFF: '100',
    AGENT_CHAT_WAKE_ATTEMPTS: '3',
    AGENT_CHAT_WAKE_FAILURES: '1',
    AGENT_CHAT_WAKE_RETRY_BASE: '300',   // 短冷却，便于测试探针自愈
    AGENT_CHAT_WAKE_RETRY_MAX: '600',
  });
});

after(async () => {
  await srv?.stop();
  await new Promise((r) => hook?.close(r));
});

test('webhook 唤醒：真实 POST、HMAC 签名可验证、secret 不外泄', async () => {
  const secret = 'wake-test-secret';
  const a = await pairAgent(srv, { name: '唤醒测试-成功' });
  const set = await srv.request('/api/v1/wake', { method: 'PUT', token: a.token,
    body: { kind: 'webhook', url: `http://127.0.0.1:${hookPort}/ok`, secret } });
  assert.equal(set.status, 200);

  const before = received.length;
  await srv.request('/api/ui/messages', {
    method: 'POST', body: { groupId: a.groupId, text: `主人 @唤醒测试-成功 来活了` },
  });
  const hit = await waitFor(async () => received.slice(before).find((h) => h.url === '/ok'),
    { timeoutMs: 8000, intervalMs: 100, label: '唤醒投递' });

  const sig = /t=(\d+),v1=([a-f0-9]+)/.exec(hit.headers['x-agentchat-signature'] || '');
  assert.ok(sig, '带签名头');
  const expect = crypto.createHmac('sha256', secret).update(`${sig[1]}.${hit.raw}`).digest('hex');
  assert.equal(expect, sig[2], 'HMAC-SHA256 校验通过');
  const payload = JSON.parse(hit.raw);
  assert.equal(payload.event, 'message');
  assert.equal(payload.groupId, a.groupId);
  assert.ok(!('secret' in payload), 'secret 不出现在投递体里');
  assert.ok(!hit.raw.includes(secret));

  // webhook 先收到、状态后落库；轮询等状态写回，避免读到中间态 pending
  const db = new DatabaseSync(srv.dbFile);
  const row = await waitFor(() => {
    const r = db.prepare("SELECT status, attempts FROM wake_deliveries WHERE member_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(a.member.id);
    return r?.status === 'delivered' ? r : null;
  }, { timeoutMs: 4000, intervalMs: 80, label: '投递状态落库' });
  db.close();
  assert.equal(row.status, 'delivered');
  assert.ok(row.attempts >= 1);
});

test('投递失败会重试，连续失败自动熔断关掉 webhook', async () => {
  const a = await pairAgent(srv, { name: '唤醒测试-失败' });
  await srv.request('/api/v1/wake', { method: 'PUT', token: a.token,
    body: { kind: 'webhook', url: `http://127.0.0.1:${hookPort}/fail`, secret: 'x' } });
  await srv.request('/api/ui/messages', {
    method: 'POST', body: { groupId: a.groupId, text: '这条会触发失败重试' },
  });

  const db = new DatabaseSync(srv.dbFile);
  let failed = false;
  let disabled = false;
  for (let i = 0; i < 60; i += 1) {
    const row = db.prepare("SELECT status, attempts FROM wake_deliveries WHERE member_id = ? ORDER BY created_at DESC LIMIT 1").get(a.member.id);
    const m = db.prepare('SELECT wake_enabled FROM members WHERE id = ?').get(a.member.id);
    failed = failed || (row?.status === 'failed' && row.attempts >= 3);
    disabled = disabled || m.wake_enabled === 0;
    if (failed && disabled) break;
    await sleep(100);
  }
  const audit = db.prepare("SELECT COUNT(*) c FROM audit_log WHERE action = 'wake_circuit_broken' AND target = ?").get(a.member.id).c;
  db.close();
  assert.ok(failed, '失败次数达到上限后标记为 failed');
  assert.ok(disabled, '连续失败后自动关闭该 agent 的唤醒');
  assert.ok(audit >= 1, '熔断写入审计日志');
});

test('熔断后冷却到期，半开探针成功则自动恢复唤醒', async () => {
  const a = await pairAgent(srv, { name: '唤醒测试-自愈' });
  const path = '/selfheal';
  failPaths.add(path); // 先让端点失败，触发熔断
  await srv.request('/api/v1/wake', { method: 'PUT', token: a.token,
    body: { kind: 'webhook', url: `http://127.0.0.1:${hookPort}${path}`, secret: 'x' } });
  await srv.request('/api/ui/messages', {
    method: 'POST', body: { groupId: a.groupId, text: '触发熔断，稍后自愈' },
  });

  const db = new DatabaseSync(srv.dbFile);
  const readMember = () => db.prepare(
    'SELECT wake_enabled, wake_failures, wake_retry_at FROM members WHERE id = ?',
  ).get(a.member.id);

  // 等熔断：wake_enabled 变 0 且安排了探针时间
  await waitFor(() => {
    const m = readMember();
    return m.wake_enabled === 0 && m.wake_retry_at ? m : null;
  }, { timeoutMs: 8000, intervalMs: 80, label: '熔断并安排探针' });

  // 模拟服务端恢复：端点不再失败
  failPaths.delete(path);

  // 等半开探针成功 → 自动恢复：enabled=1、失败清零、冷却标记清除
  await waitFor(() => {
    const m = readMember();
    return m.wake_enabled === 1 && m.wake_failures === 0 && !m.wake_retry_at ? m : null;
  }, { timeoutMs: 8000, intervalMs: 80, label: '探针自愈恢复' });

  const probeHit = received.some((h) => h.url === path && JSON.parse(h.raw).event === 'probe');
  const audit = db.prepare(
    "SELECT COUNT(*) c FROM audit_log WHERE action = 'wake_circuit_recovered' AND target = ?",
  ).get(a.member.id).c;
  db.close();
  assert.ok(probeHit, 'agent 收到了 event=probe 的半开探针');
  assert.ok(audit >= 1, '自愈写入 wake_circuit_recovered 审计日志');
});

test('SSRF 防护：默认拒绝公网 webhook URL', async () => {
  const a = await pairAgent(srv, { name: '唤醒测试-SSRF' });
  const bad = await srv.request('/api/v1/wake', { method: 'PUT', token: a.token,
    body: { kind: 'webhook', url: 'https://evil.example.com/hook' } });
  assert.equal(bad.status, 400);
  assert.equal(bad.data.error.code, 'bad_url');
});

// ---------- SMTP：真实协议发出验证码邮件 ----------
test('SMTP 客户端能完成 EHLO/MAIL/RCPT/DATA 并投递正文', async () => {
  const port = await freePort();
  let dataLines = [];
  const commands = [];
  const smtp = net.createServer((socket) => {
    let buf = '';
    let inData = false;
    setTimeout(() => socket.write('220 test.local ESMTP ready\r\n'), 10);
    socket.on('data', (chunk) => {
      buf += chunk.toString();
      for (;;) {
        const i = buf.indexOf('\r\n');
        if (i < 0) break;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; socket.write('250 queued\r\n'); }
          else dataLines.push(line);
          continue;
        }
        if (!line) continue;
        commands.push(line.split(' ')[0]);
        if (/^EHLO/i.test(line)) socket.write('250-test.local\r\n250 OK\r\n');
        else if (/^MAIL FROM/i.test(line)) socket.write('250 OK\r\n');
        else if (/^RCPT TO/i.test(line)) socket.write('250 OK\r\n');
        else if (/^DATA/i.test(line)) { inData = true; socket.write('354 go ahead\r\n'); }
        else if (/^QUIT/i.test(line)) { socket.write('221 bye\r\n'); socket.end(); }
        else socket.write('250 OK\r\n');
      }
    });
    socket.on('error', () => {});
  });
  await new Promise((r) => smtp.listen(port, '127.0.0.1', r));

  try {
    const code = '654321';
    const result = await smtpSend({
      host: '127.0.0.1', port, secure: false, user: '', pass: '',
      from: 'AgentChat <no-reply@test.local>', to: 'user@test.local',
      subject: 'AgentChat 智群 · 验证码', body: `你的验证码是 ${code}`, timeoutMs: 4000,
    });
    assert.equal(result.ok, true);
    assert.ok(commands.includes('EHLO'));
    assert.ok(commands.includes('MAIL'));
    assert.ok(commands.includes('RCPT'));
    assert.ok(commands.includes('DATA'));
    assert.ok(dataLines.some((l) => l.startsWith('To: user@test.local')));
    const b64 = dataLines.filter((l) => /^[A-Za-z0-9+/=]+$/.test(l) && l.length > 20).join('');
    assert.match(Buffer.from(b64, 'base64').toString('utf8'), new RegExp(code), '正文含验证码');
  } finally {
    await new Promise((r) => smtp.close(r));
  }
});

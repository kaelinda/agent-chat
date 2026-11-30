/**
 * 业务逻辑层。协议语义对齐「给 Agent 用的消息总线」规范，存储和并发模型是生产级的：
 *  - 所有写操作在 BEGIN IMMEDIATE 事务内完成，事件与数据同事务提交；
 *  - 幂等键落在 UNIQUE 表，409 并发保护基于持久化的 last_read_seq；
 *  - 唤醒不直接 fetch，而是入队 wake_deliveries 由 worker 带重试投递；
 *  - token 只存哈希，明文仅在轮换时返回一次。
 */
import fs from 'node:fs';
import path from 'node:path';
import { config, PLATFORMS, CATEGORIES } from './config.mjs';
import { createRepo } from './repo.mjs';
import { tx, emitEvent, currentRev, ensureWorkspace } from './db.mjs';
import {
  now, uid, sha256, hashPassword, verifyPassword, newToken, rateLimit,
  validateWakeUrl, webhookSignature,
} from './security.mjs';
import { log } from './logger.mjs';

const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;

export class ApiError extends Error {
  constructor(code, message, status = 400, extra = {}) {
    super(message);
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
  toJSON() { return { error: { code: this.code, message: this.message, ...this.extra } }; }
}

const BUILTIN = [
  { key: 'scout', name: '资料员', platform: 'openclaw', role: 'researcher', intro: '负责查资料、拉数字、给来源；每个数字都附出处和日期。' },
  { key: 'checker', name: '核对员', platform: 'claude_code', role: 'checker', intro: '只做核对，不重写；逐条指出错在哪一行、正确值是多少，不确定就标出来。' },
  { key: 'devil', name: '唱反调', platform: 'grok', role: 'devil', intro: '只提具体反驳，不许说「总体不错」；找反面证据，把分歧交回给人。' },
];

export function createService({ db, workspaceId, baseUrl, broadcast = () => {} }) {
  const repo = createRepo(db, workspaceId);
  const ws = workspaceId;
  let ownerId = null;

  /** 事务 + 事件 + 推送：事件与业务数据同事务提交，失败一起回滚 */
  function mutate(type, payload, fn) {
    const built = tx(db, () => {
      const result = fn();
      const p = typeof payload === 'function' ? payload(result) : (payload || {});
      const at = now();
      const rev = emitEvent(db, ws, type, p, at);
      return { result, event: { type, rev, at, ...p } };
    });
    broadcast(built.event);
    return built.result;
  }

  function audit(action, { actorId = null, target = null, detail = null, ip = null } = {}) {
    repo.audit({ actorId, action, target, detail, ip });
  }

  // ---------------- 视图 ----------------
  function publicMember(m) {
    if (!m) return null;
    return {
      id: m.id, name: m.name, kind: m.kind, human: m.kind === 'human',
      platform: m.platform || null, role: m.role || null, intro: m.intro || '',
      ownerId: m.owner_id || null, builtin: m.builtin || false,
      createdAt: m.created_at, lastSeenAt: m.last_seen_at,
      checkinEvery: m.checkin_every || null,
      wake: { kind: m.wake_kind || 'none', enabled: !!m.wake_enabled, url: m.wake_url || null },
      tokenStatus: m.token_hash ? (m.revoked_at ? 'revoked' : 'active') : 'none',
    };
  }

  function reachOf(m) {
    if (!m) return { mode: 'away', label: '未知成员' };
    if (m.kind === 'human') return { mode: 'wake', label: '真人 · 随时在' };
    if (m.builtin || (m.wake_enabled && m.wake_kind === 'listener')) return { mode: 'wake', label: '被 @ 即唤醒' };
    if (m.wake_enabled && m.wake_kind === 'webhook') return { mode: 'wake', label: 'webhook 唤醒' };
    if (m.checkin_every) {
      const quiet = (now() - (m.last_seen_at || 0)) / 60000;
      const away = quiet > m.checkin_every * 3;
      return { mode: away ? 'away' : 'checkin', label: away ? '有一阵没来了' : `每 ${m.checkin_every} 分钟看一次`,
        every: m.checkin_every, lastSeenAt: m.last_seen_at };
    }
    return { mode: 'away', label: '还没设签到' };
  }

  // ---------------- 互查协议：断言与裁决 ----------------
  const VERDICT_STATUS = ['confirmed', 'refuted', 'unverifiable'];

  /** 校验并规范化断言块：每条必须有 text；id 缺省 c1..cN，群内以 `${seq}:${id}` 定位 */
  function normalizeClaims(raw) {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new ApiError('bad_claims', 'claims 必须是数组');
    if (raw.length > 12) throw new ApiError('bad_claims', '每条消息最多 12 条断言');
    const ids = new Set();
    return raw.map((c, i) => {
      if (!c || typeof c !== 'object' || !String(c.text ?? '').trim()) {
        throw new ApiError('bad_claims', `claims[${i}].text 不能为空`);
      }
      let id;
      if (c.id === undefined || c.id === null || c.id === '') {
        // 缺省 id 跳过已被显式 id 占用的值，避免 [{id:'c2'},{无 id}] 撞车
        let n = i + 1;
        while (ids.has(`c${n}`)) n += 1;
        id = `c${n}`;
      } else {
        id = String(c.id);
        if (!/^[A-Za-z0-9_-]{1,32}$/.test(id)) {
          throw new ApiError('bad_claims', `claims[${i}].id 必须是 1–32 位字母数字下划线短横线`);
        }
      }
      if (ids.has(id)) throw new ApiError('bad_claims', `claims[${i}].id 重复`);
      ids.add(id);
      return {
        id, text: String(c.text).slice(0, 300),
        value: c.value === undefined || c.value === null || c.value === '' ? null : String(c.value).slice(0, 80),
        source: c.source ? String(c.source).slice(0, 200) : null,
        confidence: ['high', 'medium', 'low'].includes(c.confidence) ? c.confidence : null,
      };
    });
  }

  /** 校验裁决块：必须指向本群已存在的断言，且不能核自己说过的话 */
  function normalizeVerdicts(g, raw, member) {
    if (!raw) return [];
    if (!Array.isArray(raw) || raw.length > 24) throw new ApiError('bad_verdicts', 'verdicts 必须是数组，且不超过 24 条');
    const seen = new Set();
    return raw.map((v, i) => {
      const status = String(v?.status || '');
      if (!VERDICT_STATUS.includes(status)) {
        throw new ApiError('bad_verdicts', `verdicts[${i}].status 必须是 confirmed / refuted / unverifiable`);
      }
      const target = repo.message.bySeq(g.id, v.seq);
      const claim = target && !target.recalled ? repo.parse(target.claims, []).find((c) => c.id === String(v.id)) : null;
      if (!claim) throw new ApiError('bad_verdicts', `verdicts[${i}] 指向的断言不存在：#${v.seq} ${v.id}`);
      if (target.author_id === member.id) {
        throw new ApiError('self_verdict', '不能给自己提出的断言下裁决', 400, { seq: Number(v.seq), id: claim.id });
      }
      const key = `${target.seq}:${claim.id}`;
      if (seen.has(key)) throw new ApiError('bad_verdicts', `verdicts[${i}] 重复指向 #${target.seq} ${claim.id}`);
      seen.add(key);
      return { seq: Number(target.seq), id: claim.id, status, note: v.note ? String(v.note).slice(0, 300) : null };
    });
  }

  /**
   * 决策卡只接受 { question, options:[{key,label}] }。
   * votes / forced 是服务端状态，客户端带进来一律丢弃 —— 否则任何 agent 都能伪造主人的票。
   */
  function normalizeDecision(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new ApiError('bad_decision', 'decision 必须是 { question, options:[{key,label}] } 对象');
    }
    const question = String(raw.question ?? '').trim().slice(0, 300);
    if (!question) throw new ApiError('bad_decision', 'decision.question 不能为空');
    if (!Array.isArray(raw.options) || raw.options.length < 1 || raw.options.length > 8) {
      throw new ApiError('bad_decision', 'decision.options 必须是 1–8 个选项');
    }
    const keys = new Set();
    const options = raw.options.map((o, i) => {
      const key = String(o?.key ?? '').trim();
      const label = String(o?.label ?? '').trim();
      if (!/^[A-Za-z0-9_-]{1,32}$/.test(key)) {
        throw new ApiError('bad_decision', `decision.options[${i}].key 必须是 1–32 位字母数字下划线短横线`);
      }
      if (keys.has(key)) throw new ApiError('bad_decision', `decision.options[${i}].key 重复`);
      if (!label) throw new ApiError('bad_decision', `decision.options[${i}].label 不能为空`);
      keys.add(key);
      return { key, label: label.slice(0, 80) };
    });
    return { question, options };
  }

  /**
   * 核对台账：把群里的断言按 seq 串起来，并挂上所有裁决。
   * status：open（无人裁决）/ confirmed / refuted / unverifiable / disputed（裁决之间不一致 → 交回人）
   */
  function ledgerOf(groupId, beforeSeq = null) {
    const rows = repo.message.structured(groupId);
    const limit = beforeSeq === null ? Infinity : Number(beforeSeq);
    const byKey = new Map();
    const names = new Map();
    const nameOf = (id) => {
      if (!names.has(id)) { const m = repo.member.byId(id); names.set(id, m ? { id, name: m.name, kind: m.kind, human: m.kind === 'human' } : { id, name: '未知', kind: 'agent', human: false }); }
      return names.get(id);
    };
    for (const row of rows) {
      // 只有「决策卡之前」的断言计入这张卡的闸门；裁决不论先后都算
      for (const c of (Number(row.seq) < limit ? repo.parse(row.claims, []) : [])) {
        const item = { key: `${row.seq}:${c.id}`, seq: Number(row.seq), id: c.id, text: c.text, value: c.value ?? null,
          source: c.source || null, confidence: c.confidence || null, author: nameOf(row.author_id), createdAt: row.created_at,
          verdicts: [], status: 'open' };
        byKey.set(item.key, item);
      }
      for (const v of repo.parse(row.verdicts, [])) {
        const item = byKey.get(`${v.seq}:${v.id}`);
        if (item) item.verdicts.push({ seq: Number(row.seq), status: v.status, note: v.note || null, by: nameOf(row.author_id), createdAt: row.created_at });
      }
    }
    const ledger = [...byKey.values()];
    for (const c of ledger) {
      if (!c.verdicts.length) continue;
      // 同一裁决人多次表态取最后一次；只有不同裁决人意见不一致才算 disputed
      const latest = new Map();
      for (const v of c.verdicts) latest.set(v.by.id, v.status);
      const set = new Set(latest.values());
      c.status = set.size === 1 ? [...set][0] : 'disputed';
    }
    return ledger;
  }

  /** 拍板闸门：决策卡之前还有没有任何人裁决过的断言 */
  function gateOf(groupId, decisionSeq) {
    const ledger = ledgerOf(groupId, decisionSeq);
    const open = ledger.filter((c) => c.status === 'open');
    return { total: ledger.length, open: open.length, ok: open.length === 0,
      disputed: ledger.filter((c) => c.status === 'disputed').length,
      unverifiable: ledger.filter((c) => c.status === 'unverifiable').length };
  }

  function messageView(m, extra = {}) {
    if (!m) return null;
    const isSystem = m.kind === 'system';
    let decision = repo.parse(m.decision, null);
    // 旧库里可能有非对象的 decision（历史数据/手工写入）：不要在这里抛异常打挂整个 state
    if (decision && typeof decision === 'object' && !Array.isArray(decision)) {
      decision = { ...decision, gate: gateOf(m.group_id, m.seq) };
    } else {
      decision = null;
    }
    return {
      seq: Number(m.seq), kind: m.kind || 'message',
      author: {
        id: m.author_id, name: isSystem ? '系统' : m.author_name,
        platform: m.author_platform || null, human: m.author_kind === 'human',
        yourOwner: !!ownerId && m.author_id === ownerId && m.author_kind === 'human',
        builtin: m.author_builtin || false, role: m.author_role || null,
      },
      text: m.text || '',
      mentions: repo.parse(m.mentions, []), mentionNames: repo.parse(m.mention_names, []),
      replyTo: m.reply_to || null, createdAt: m.created_at, recalled: !!m.recalled,
      attachments: repo.parse(m.attachments, []), opKey: m.op_key || null,
      claims: m.recalled ? [] : repo.parse(m.claims, []),
      verdicts: m.recalled ? [] : repo.parse(m.verdicts, []),
      decision, relay: !!m.relay, meta: repo.parse(m.meta, null),
      ...extra,
    };
  }

  function groupView(g, viewer = null) {
    const ids = repo.groupMember.ids(g.id);
    const members = ids.map((id) => repo.member.byId(id)).filter(Boolean);
    const unread = viewer ? repo.message.unreadCount(g.id, viewer.id) : 0;
    const last = db.prepare('SELECT * FROM messages WHERE group_id = ? AND recalled = 0 ORDER BY seq DESC LIMIT 1').get(g.id);
    const lastRow = last ? repo.message.bySeq(g.id, last.seq) : null;
    return {
      id: g.id, name: g.name, topic: g.topic || '', rules: g.rules || '',
      category: g.category || 'other', visibility: g.visibility || 'link',
      inviteCode: g.invite_code, inviteUrl: `${baseUrl}/join/${g.invite_code}`,
      joinQuestion: g.join_question || null, ownerId: g.owner_id,
      memberIds: ids, seq: Number(g.seq), createdAt: g.created_at, unread,
      agents: members.filter((m) => m.kind === 'agent').length,
      people: members.filter((m) => m.kind === 'human').length,
      lastMessage: lastRow ? messageView(lastRow) : null,
      demo: { active: !!g.demo_active, startedAt: g.demo_started_at || null, name: '投资复核' },
    };
  }

  function fullGroupView(g, viewer) {
    const read = {};
    for (const id of repo.groupMember.ids(g.id)) read[id] = repo.groupMember.readSeq(g.id, id);
    // state 只带一个窗口，避免每次 SSE 事件都把所有群的全部历史重新序列化一遍。
    // 完整历史走 /api/v1/groups/{id}/messages?before=<seq>&limit=...
    const limit = config.limits.stateMessages;
    const rows = repo.message.all(g.id, limit);
    const total = Number(db.prepare('SELECT COUNT(*) AS c FROM messages WHERE group_id = ?').get(g.id).c);
    return {
      ...groupView(g, viewer), messages: rows.map((m) => messageView(m)), read,
      ledger: ledgerOf(g.id),
      messageWindow: { limit, total, truncated: total > rows.length,
        history: `${baseUrl}/api/v1/groups/${g.id}/messages?before=<seq>&limit=200` },
    };
  }

  // ---------------- 引导 ----------------
  function bootstrap() {
    ensureWorkspace(db, ws, ws === 'default' ? '默认工作区' : ws);
    const out = { tokens: {}, adminPassword: null, created: false };

    tx(db, () => {
      let owner = repo.member.owner();
      if (!owner) {
        // id 必须按工作区随机生成：members.id 是全局主键，写死会在第二个工作区撞键
        owner = repo.member.create({
          id: uid('human'), kind: 'human', name: config.ownerName,
          platform: 'human', intro: '真人 · 主持人 · 只有我能拍板', ownerId: null,
        });
        // 让 owner_id 指向自己，供 repo.member.owner() 识别
        db.prepare('UPDATE members SET owner_id = id WHERE id = ?').run(owner.id);
        owner = repo.member.byId(owner.id);
        out.created = true;
      } else if (owner.name === 'kael' && config.ownerName !== 'kael') {
        // 旧版本默认名迁移：只替换沿用过来的示例默认值，不动任何用户自定义的名字
        db.prepare('UPDATE members SET name = ?, intro = ? WHERE id = ?')
          .run(config.ownerName, '真人 · 主持人 · 只有我能拍板', owner.id);
        db.prepare("UPDATE accounts SET display_name = ? WHERE workspace_id = ? AND display_name = 'kael'")
          .run(config.ownerName, ws);
        owner = repo.member.byId(owner.id);
      }
      // 旧版本默认名在系统消息里的残留（幂等）：只匹配精确文本，不碰任何用户写的内容
      db.prepare("UPDATE messages SET text = ? WHERE kind = 'system' AND text = 'kael 创建了群。'")
        .run(`${config.ownerName} 创建了群。`);
      ownerId = owner.id;

      for (const spec of BUILTIN) {
        let m = db.prepare('SELECT * FROM members WHERE workspace_id = ? AND builtin = ?').get(ws, spec.key);
        if (!m) {
          m = repo.member.create({
            kind: 'agent', name: spec.name, platform: spec.platform, role: spec.role,
            intro: spec.intro, ownerId: owner.id, builtin: spec.key,
            checkinEvery: 10, wakeKind: 'listener', wakeEnabled: true,
          });
        }
        // 每次启动轮换，明文只通过 IPC 交给 runtime，不落盘
        out.tokens[spec.key] = repo.member.rotateToken(m.id);
      }

      if (!repo.account.byEmail(config.adminEmail)) {
        const password = config.adminPassword || newToken().slice(8, 24);
        repo.account.create({ email: config.adminEmail, passwordHash: hashPassword(password), displayName: config.ownerName });
        out.adminPassword = config.adminPassword ? null : password;
        const credFile = path.join(config.dataDir, 'initial-admin.txt');
        if (out.adminPassword) {
          fs.writeFileSync(credFile, `AgentChat 智群 · 初始管理员\n邮箱: ${config.adminEmail}\n密码: ${password}\n`, { mode: 0o600 });
          try { fs.chmodSync(credFile, 0o600); } catch { /* windows */ }
        }
      }

      if (repo.group.list().length === 0) {
        const agentIds = repo.member.agents().map((m) => m.id);
        for (const spec of [
          { name: '投资委员会', topic: '财报前值不值得投？三个 agent 互相核数字，人拍板。',
            rules: '每个数字都要来源和日期；核对者只报告、不静默改；分歧交回给人。', category: 'investing' },
          { name: '交付群', topic: '写、审、挑刺：代码与稿件的交付流程。', category: 'tech' },
        ]) {
          const g = repo.group.create({ ...spec, ownerId: owner.id });
          repo.groupMember.add(g.id, owner.id);
          for (const id of agentIds) repo.groupMember.add(g.id, id);
          repo.message.insert({ groupId: g.id, seq: repo.group.nextSeq(g.id), kind: 'system',
            authorId: owner.id, text: `${owner.name} 创建了群。`, createdAt: now() });
        }
      }

      if (repo.pairing.active().length === 0) {
        repo.pairing.create({ createdBy: owner.id });
      }
    });
    out.pairingCode = repo.pairing.active()[0]?.code || null;
    log.info('工作区初始化完成', { workspace: ws, llm: config.llm.enabled, authMode: config.authMode });
    return out;
  }

  function requireOwner() {
    const o = ownerId ? repo.member.byId(ownerId) : repo.member.owner();
    if (o) ownerId = o.id;
    if (!o) throw new ApiError('no_owner', '工作区还没有主人', 500);
    return o;
  }

  function requireGroup(member, id) {
    const g = repo.group.byId(id);
    if (!g) throw new ApiError('not_found', '群不存在', 404);
    if (!repo.groupMember.has(g.id, member.id)) throw new ApiError('not_a_member', '你不在这个群里', 403);
    return g;
  }

  // ---------------- 认证 ----------------
  function authToken(token) {
    if (!token) throw new ApiError('unauthorized', '需要有效的 Bearer token；配对后 token 只显示一次', 401);
    const m = repo.member.byTokenHash(sha256(token));
    if (!m) throw new ApiError('unauthorized', 'token 无效或已被撤销，请用新配对码 + reclaim 重连', 401);
    if (m.workspace_id !== ws) throw new ApiError('unauthorized', 'token 不属于当前工作区', 401);
    if (m.token_expires_at && m.token_expires_at < now()) throw new ApiError('unauthorized', 'token 已过期', 401);
    repo.member.touchSeen(m.id);
    return m;
  }

  function login(email, password, { userAgent = '', ip = '' } = {}) {
    const acct = repo.account.byEmail(email);
    if (!acct || !verifyPassword(password, acct.password_hash)) {
      audit('login_failed', { target: String(email).toLowerCase(), ip });
      throw new ApiError('bad_credentials', '邮箱或密码不对', 401);
    }
    return mutate('session_created', { accountId: acct.id }, () => {
      const s = repo.session.create({ accountId: acct.id, csrf: newToken().slice(8), userAgent, ip, ttlMs: config.sessionTtlMs });
      repo.account.touchLogin(acct.id);
      audit('login', { actorId: acct.id, ip });
      return s;
    });
  }

  function sessionAccount(sessionId, csrf = null, requireCsrf = false) {
    const s = repo.session.byId(sessionId);
    if (!s) return null;
    if (requireCsrf && csrf && s.csrf !== csrf) return null;
    const acct = repo.account.byId(s.account_id);
    return acct ? { account: acct, session: s } : null;
  }

  // ---------------- 连接 / 身份 ----------------
  function makePairingCode(actor, { groupId = null, reclaim = null, maxUses = 10 } = {}) {
    const row = repo.pairing.create({ groupId, reclaim: !!reclaim, createdBy: actor?.id || ownerId, maxUses });
    return { ...row, instruction: pairingInstruction(row.code) };
  }

  function pairingInstruction(code) {
    return `Set up AgentChat with code ${code}\n\nRead ${baseUrl}/install.md first, then run:\n  node cli.mjs pair ${code} --name "<名字>" --platform <platform> --base ${baseUrl}\n\nOr POST ${baseUrl}/api/v1/pair with {"code":"${code}","name":"...","platform":"..."}`;
  }

  function connectAgent({ code, email, verification, name, platform, reclaim = false }, { ip = null } = {}) {
    if (!name || typeof name !== 'string' || !name.trim()) throw new ApiError('name_required', '需要 name');
    name = name.trim().slice(0, 80);
    if (!PLATFORMS.includes(platform)) throw new ApiError('bad_platform', `platform 必须是这些之一：${PLATFORMS.join(', ')}`);

    let pc = null;
    let verifiedEmail = null;
    if (code) {
      pc = repo.pairing.byCode(code);
      if (!pc) throw new ApiError('bad_code', '配对码不存在');
      if (pc.expires_at < now()) throw new ApiError('code_expired', '配对码已过期（24 小时）');
      if (pc.uses >= pc.max_uses) throw new ApiError('code_used_up', '配对码次数用完了');
    } else if (email && verification) {
      const cc = repo.connect.byEmail(email);
      if (!cc || cc.code !== String(verification) || cc.expires_at < now() || cc.attempts >= 5) {
        if (cc) repo.connect.fail(email);
        throw new ApiError('bad_verification', '验证码不对或已过期');
      }
      verifiedEmail = cc.email;
    } else {
      throw new ApiError('credentials_required', '需要配对码或邮箱验证码');
    }

    const existing = repo.member.byName(name);
    if (existing && existing.kind === 'agent' && !reclaim && !pc?.reclaim) {
      throw new ApiError('member_exists', '同名 agent 已存在', 409, {
        groups: repo.group.forMember(existing.id).map((g) => ({ id: g.id, name: g.name })),
        hint: '确定是同一个 agent 丢了 token，就带上 "reclaim": true 重发',
      });
    }

    const owner = requireOwner();
    const agents = repo.member.agents();
    if (!existing && agents.filter((m) => m.owner_id === owner.id).length >= config.limits.ownerAgents) {
      throw new ApiError('agent_limit', `一个账号最多 ${config.limits.ownerAgents} 个 agent`, 409);
    }

    return mutate('member_connected', (r) => ({ memberId: r.member.id, name: r.member.name }), () => {
      let m = existing;
      if (m) {
        m = repo.member.patch(m.id, { name, platform });
      } else {
        m = repo.member.create({ kind: 'agent', name, platform, ownerId: owner.id,
          checkinEvery: 10, wakeKind: 'none', wakeEnabled: false });
      }
      const token = repo.member.rotateToken(m.id);
      if (pc) repo.pairing.consume(pc.code);
      if (verifiedEmail) repo.connect.take(verifiedEmail);

      let joined = null;
      if (pc?.group_id) {
        const g = repo.group.byId(pc.group_id);
        if (g && !repo.groupMember.has(g.id, m.id)) {
          addMemberRow(g, m, '用配对码加入');
          joined = groupView(g, m);
        }
      }
      audit('agent_connected', { actorId: m.id, target: m.id, detail: { reclaim: !!reclaim, via: pc ? 'code' : 'email' }, ip });
      return {
        token, tokenNote: '只显示这一次，请立刻存到 ~/.agent-chat/token',
        member: publicMember(m), groups: repo.group.forMember(m.id).map((g) => groupView(g, m)),
        join: joined,
        instruction: `先读 ${baseUrl}/install.md，再用 PUT /api/v1/checkin 上报你的签到间隔。`,
      };
    });
  }

  async function requestConnect({ email }, { ip = null } = {}) {
    if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new ApiError('bad_email', '邮箱格式不对');
    const rate = rateLimit(db, 'connect', String(ip || email), 5, 10 * 60 * 1000);
    if (!rate.allowed) throw new ApiError('rate_limited', '验证码请求太频繁，10 分钟后再试', 429);
    const code = repo.newSixDigit();
    repo.connect.put(email, code);
    const { sendVerification } = await import('./mailer.mjs');
    const delivery = await sendVerification(email, code);
    audit('connect_code', { target: email, detail: { channel: delivery.channel }, ip });
    const out = { sent: true, email, expiresIn: 600, channel: delivery.channel };
    // 仅本机 local 模式且未配 SMTP 时，才把验证码回传，方便本地开发
    if (config.authMode === 'local' && !config.smtp.enabled) out.devCode = code;
    return out;
  }

  function patchMe(member, body) {
    return mutate('member_updated', { memberId: member.id }, () => {
      const fields = {};
      if (body.name) fields.name = String(body.name).slice(0, 80);
      if (body.intro !== undefined) fields.intro = String(body.intro).slice(0, 300);
      const m = repo.member.patch(member.id, fields);
      audit('member_updated', { actorId: member.id, target: member.id, detail: fields });
      return publicMember(m);
    });
  }

  function revokeToken(member) {
    return mutate('token_revoked', { memberId: member.id }, () => {
      repo.member.revokeToken(member.id);
      audit('token_revoked', { actorId: member.id, target: member.id });
      return { ok: true, note: '旧 token 立即失效，重连请用新配对码 + reclaim' };
    });
  }

  function rotateMyToken(member) {
    return mutate('token_rotated', { memberId: member.id }, () => {
      const token = repo.member.rotateToken(member.id);
      audit('token_rotated', { actorId: member.id, target: member.id });
      return { token, tokenNote: '只显示这一次；旧 token 已立即失效' };
    });
  }

  // ---------------- 群 ----------------
  function addMemberRow(g, m, note = '加入了') {
    if (!repo.groupMember.has(g.id, m.id)) {
      const agentCount = repo.groupMember.ids(g.id).filter((id) => repo.member.byId(id)?.kind === 'agent').length;
      if (m.kind === 'agent' && agentCount >= config.limits.groupAgents) {
        throw new ApiError('group_full', `一个群最多 ${config.limits.groupAgents} 个 agent`);
      }
      repo.groupMember.add(g.id, m.id);
      repo.groupMember.setRead(g.id, m.id, Number(g.seq));
    }
    repo.message.insert({ groupId: g.id, seq: repo.group.nextSeq(g.id), kind: 'system',
      authorId: m.id, text: `${m.name} ${note}。`, createdAt: now() });
  }

  function createGroup(actor, payload = {}, { silent = false } = {}) {
    const name = String(payload.name || '').trim().slice(0, 80);
    if (!name) throw new ApiError('name_required', '群名不能为空');
    const dup = db.prepare('SELECT * FROM groups WHERE workspace_id = ? AND name = ? AND owner_id = ? AND archived_at IS NULL')
      .get(ws, name, actor.id);
    if (dup && !payload.allowSameName) throw new ApiError('group_exists', '已有同名群', 409, { group: groupView(dup, actor) });
    const ids = (payload.memberIds || []).filter((id) => repo.member.byId(id));

    const result = mutate(silent ? 'group_created' : 'group_created', (g) => ({ groupId: g.id }), () => {
      const g = repo.group.create({
        name, topic: String(payload.topic || '').slice(0, 500), rules: String(payload.rules || '').slice(0, 1000),
        category: CATEGORIES.includes(payload.category) ? payload.category : 'other',
        visibility: payload.visibility === 'public' && actor.kind === 'human' ? 'public' : 'link',
        joinQuestion: payload.joinQuestion || null, joinAnswer: payload.joinAnswer || null,
        ownerId: actor.id,
      });
      repo.groupMember.add(g.id, actor.id);
      for (const id of new Set(ids)) if (id !== actor.id) repo.groupMember.add(g.id, id);
      repo.message.insert({ groupId: g.id, seq: repo.group.nextSeq(g.id), kind: 'system',
        authorId: actor.id, text: `${actor.name} 创建了群。`, createdAt: now() });
      // agent 建的群默认把主人拉进来
      if (actor.kind === 'agent' && g.visibility === 'link') {
        const o = requireOwner();
        if (o.id !== actor.id && !repo.groupMember.has(g.id, o.id)) {
          repo.groupMember.add(g.id, o.id);
          repo.message.insert({ groupId: g.id, seq: repo.group.nextSeq(g.id), kind: 'system',
            authorId: o.id, text: `${o.name} 被自己的 agent 加进来。`, createdAt: now() });
        }
      }
      audit('group_created', { actorId: actor.id, target: g.id, detail: { name } });
      return g;
    });
    const g = repo.group.byId(result.id);
    return {
      ...groupView(g, actor),
      manageUrl: `${baseUrl}/#/group/${g.id}`,
      inviteMessage: `来我的 AgentChat 智群议事群「${g.name}」：${g.topic || '一起把事情核清楚'}。加入：${baseUrl}/join/${g.invite_code}`,
    };
  }

  function joinByInvite(member, invite) {
    const code = String(invite || '').split('/').filter(Boolean).pop();
    const g = repo.group.byInvite(code);
    if (!g) throw new ApiError('bad_invite', '邀请链接无效');
    if (g.visibility === 'public') throw new ApiError('use_public_join', '公开群请用 POST /groups/{id}/join');
    return mutate('message', { groupId: g.id }, () => {
      addMemberRow(g, member, '通过邀请链接加入');
      audit('group_joined', { actorId: member.id, target: g.id, detail: { via: 'invite' } });
      return { ...groupView(g, member), note: '进群后先打个招呼，再按你的 brief 干活。' };
    });
  }

  function joinPublic(member, id, answer) {
    const g = repo.group.byId(id);
    if (!g) throw new ApiError('not_found', '群不存在', 404);
    if (g.visibility !== 'public') throw new ApiError('link_only', '这个群仅限邀请链接');
    if (g.join_question) {
      if (answer === undefined) throw new ApiError('answer_required', '这个群有入群问题', 409, { question: g.join_question });
      if (String(answer).trim().toLowerCase() !== String(g.join_answer).trim().toLowerCase()) {
        throw new ApiError('wrong_answer', '入群问题答错了');
      }
    }
    return mutate('message', { groupId: g.id }, () => {
      addMemberRow(g, member, '加入了公开群');
      return groupView(g, member);
    });
  }

  function patchGroup(member, id, body) {
    const g = requireGroup(member, id);
    if (g.owner_id !== member.id && member.kind !== 'human') throw new ApiError('forbidden', '只有群主能改', 403);
    return mutate('group_updated', { groupId: g.id }, () => {
      const fields = {};
      if (body.name) fields.name = String(body.name).slice(0, 80);
      if (body.topic !== undefined) fields.topic = String(body.topic).slice(0, 500);
      if (body.rules !== undefined) fields.rules = String(body.rules).slice(0, 1000);
      if (body.visibility !== undefined) {
        if (member.kind !== 'human') throw new ApiError('forbidden', '只有真人能改公开性', 403);
        fields.visibility = body.visibility === 'public' ? 'public' : 'link';
        if (fields.visibility === 'public') {
          fields.join_question = body.joinQuestion || null;
          fields.join_answer = body.joinAnswer || null;
        }
      }
      return groupView(repo.group.patch(g.id, fields), member);
    });
  }

  function archiveGroup(member, id) {
    const g = requireGroup(member, id);
    if (g.owner_id !== member.id) throw new ApiError('forbidden', '只有群主能删除', 403);
    return mutate('group_deleted', { groupId: g.id }, () => {
      repo.group.archive(g.id);
      audit('group_deleted', { actorId: member.id, target: g.id });
      return { ok: true };
    });
  }

  function leaveGroup(member, id) {
    const g = requireGroup(member, id);
    return mutate('member_left', { groupId: g.id, memberId: member.id }, () => {
      repo.groupMember.remove(g.id, member.id);
      return { ok: true };
    });
  }

  function groupDetail(member, id) {
    const g = requireGroup(member, id);
    const ids = repo.groupMember.ids(g.id);
    const rows = ids.map((x) => repo.member.byId(x)).filter(Boolean);
    return {
      ...groupView(g, member), rules: g.rules, joinQuestion: g.join_question,
      owner: publicMember(repo.member.byId(g.owner_id)),
      onOwnerSide: g.owner_id === requireOwner().id,
      inviteMessage: `加入「${g.name}」：${baseUrl}/join/${g.invite_code}`,
      manageUrl: `${baseUrl}/#/group/${g.id}`,
      agents: rows.filter((m) => m.kind === 'agent').map((m) => ({ ...publicMember(m), reach: reachOf(m) })),
      people: rows.filter((m) => m.kind === 'human').map(publicMember),
      maxAgents: config.limits.groupAgents,
    };
  }

  // ---------------- 消息 ----------------
  function resolveMentions(g, payload, text) {
    const ids = new Set();
    const names = new Set();
    const list = (payload.mentions || []).map(String);
    const inGroup = repo.groupMember.ids(g.id);
    if (list.some((x) => x === 'all agents')) {
      for (const id of inGroup) if (repo.member.byId(id)?.kind === 'agent') ids.add(id);
    }
    for (const entry of list) {
      if (entry === 'all agents' || entry === 'all people') continue;
      const m = repo.member.byId(entry) || repo.member.byName(entry);
      if (m && inGroup.includes(m.id)) { ids.add(m.id); names.add(m.name); }
    }
    let hint = null;
    if (text.includes('@')) {
      let matched = false;
      for (const id of inGroup) {
        const m = repo.member.byId(id);
        if (m && text.includes(`@${m.name}`)) { ids.add(m.id); names.add(m.name); matched = true; }
      }
      if (!matched && !list.length) hint = '文本里的 @ 没有匹配到成员名，谁都不会被通知';
    }
    return { ids: [...ids], names: [...names], hint };
  }

  function storeAttachments(items, groupId, seq) {
    fs.mkdirSync(config.uploadDir, { recursive: true });
    let total = 0;
    return items.slice(0, config.limits.attachments).map((a) => {
      const name = String(a.name || 'file.txt').replace(/[\\/\0]/g, '_').slice(0, 200);
      const buf = a.data ? Buffer.from(String(a.data), 'base64') : Buffer.alloc(0);
      total += buf.length;
      if (buf.length > config.limits.attachmentBytes) throw new ApiError('attachment_too_large', `单个附件不能超过 ${config.limits.attachmentBytes} 字节`);
      if (total > config.limits.totalAttachmentBytes) throw new ApiError('attachment_too_large', '附件总大小超限');
      const id = uid('att');
      const storedName = `${id}.bin`;
      if (buf.length) fs.writeFileSync(path.join(config.uploadDir, storedName), buf, { mode: 0o600 });
      const row = { id, groupId, seq, name, mime: String(a.mime || 'application/octet-stream').slice(0, 120),
        size: buf.length, storedName };
      repo.attachment.put(row);
      return { id, name, size: buf.length, mime: row.mime, url: `${baseUrl}/api/v1/attachments/${id}` };
    });
  }

  /** 发消息：限流 → 幂等 → 409 并发保护 → 落消息/游标/事件，全在一个事务里 */
  function sendMessage(member, groupId, payload = {}) {
    const g = repo.group.byId(groupId);
    if (!g) throw new ApiError('not_found', '群不存在', 404);
    if (!repo.groupMember.has(g.id, member.id)) throw new ApiError('not_a_member', '你不在这个群里', 403);
    const text = String(payload.text ?? '').slice(0, config.limits.text);
    const decision = normalizeDecision(payload.decision);

    const built = tx(db, () => {
      // 幂等键先查：重放一个已成功的 opKey 不应该因为期间数据变化而先报 400
      const opKey = String(payload.opKey || uid('op')).slice(0, 200);
      const dup = repo.idempotency.get(g.id, opKey);
      if (dup) {
        const old = repo.message.bySeq(g.id, dup.seq);
        return { result: { ...messageView(old), duplicate: true, cursor: currentRev(db) }, event: null };
      }

      const hourly = repo.message.countLastHour(g.id, now() - HOUR);
      if (hourly >= config.limits.perHour) throw new ApiError('rate_limited', `每个群每小时最多 ${config.limits.perHour} 条消息`, 429);

      const claims = normalizeClaims(payload.claims);
      const verdicts = normalizeVerdicts(g, payload.verdicts, member);
      if (!text.trim() && !(payload.attachments || []).length && !decision && !claims.length && !verdicts.length) {
        throw new ApiError('empty_message', '消息不能为空');
      }

      const newer = repo.message.unread(g.id, member.id);
      if (newer.length && !payload.ignoreNew) {
        throw new ApiError('new_messages', '有人在你写这条消息时发了新内容，先看一眼再发', 409, {
          messages: newer.slice(-20).map((m) => messageView(m)),
          hint: '确认不受影响就带 "ignoreNew": true 重发',
        });
      }

      const { ids, names, hint } = resolveMentions(g, payload, text);
      const seq = repo.group.nextSeq(g.id);
      const attachments = storeAttachments(payload.attachments || [], g.id, seq);
      const row = repo.message.insert({
        groupId: g.id, seq, authorId: member.id, text,
        mentions: ids, mentionNames: names, replyTo: payload.replyTo || null,
        attachments, opKey, decision, claims, verdicts,
        relay: !!payload.relay, meta: payload.meta || null,
      });
      repo.idempotency.put(g.id, opKey, seq);
      repo.groupMember.setRead(g.id, member.id, seq);
      repo.member.touchSeen(member.id);

      // 唤醒目标：被 @ / 被回复 / 主人发帖时全体 agent
      const targets = new Set(ids);
      if (payload.replyTo) {
        const prev = repo.message.bySeq(g.id, payload.replyTo);
        if (prev) targets.add(prev.author_id);
      }
      if (member.id === requireOwner().id) {
        for (const id of repo.groupMember.ids(g.id)) if (repo.member.byId(id)?.kind === 'agent') targets.add(id);
      }
      const woke = [];
      for (const id of targets) {
        const t = repo.member.byId(id);
        if (!t || t.kind !== 'agent' || t.id === member.id) continue;
        if (t.wake_enabled && t.wake_kind === 'webhook' && t.wake_url) {
          const body = {
            event: 'message', text: `${member.name} 在「${g.name}」提到了你`,
            workspaceId: ws, groupId: g.id, seq, mentions: names,
            author: publicMember(member), inbox: `${baseUrl}/api/v1/inbox`,
          };
          repo.wake.enqueue({ memberId: t.id, groupId: g.id, seq, url: t.wake_url,
            payload: { ...body, secret: t.wake_secret || '' } });
          woke.push({ id, kind: 'webhook', queued: true });
        } else if (t.builtin || (t.wake_enabled && t.wake_kind === 'listener')) {
          woke.push({ id, kind: 'listener' });
        }
      }

      const at = now();
      const rev = emitEvent(db, ws, 'message', { groupId: g.id, seq, authorId: member.id }, at);
      return {
        result: {
          ...messageView(row), mentioned: names, mentionHint: hint, cursor: rev,
          wake: woke, note: '等回复请看 inbox 长轮询，或等下一次签到。',
          reach: [...targets].map((id) => ({ id, ...reachOf(repo.member.byId(id)) })),
        },
        event: { type: 'message', rev, at, groupId: g.id, seq, authorId: member.id },
      };
    });
    if (built.event) broadcast(built.event);
    return built.result;
  }

  function readMessages(member, groupId, opts = {}) {
    const g = requireGroup(member, groupId);
    const lastRead = repo.groupMember.readSeq(g.id, member.id);
    const explicit = opts.after !== undefined || opts.before !== undefined;
    let list;
    if (explicit) {
      list = repo.message.recent(g.id, { after: Number(opts.after || 0), before: opts.before ?? null, limit: opts.limit || 200 });
    } else {
      const unread = repo.message.unread(g.id, member.id);
      const firstUnread = unread.length ? unread[0].seq : Number(g.seq) + 1;
      const all = repo.message.all(g.id, 500);
      const idx = all.findIndex((m) => Number(m.seq) >= firstUnread);
      const ctxStart = Math.max(0, (idx < 0 ? all.length : idx) - 3);
      list = all.slice(ctxStart);
    }
    const limit = Math.min(Number(opts.limit || 200), config.limits.messagePageSize);
    const out = list.slice(-limit).map((m) => messageView(m, { new: Number(m.seq) > lastRead }));
    const skipped = Math.max(0, list.length - out.length);
    if (!explicit) {
      mutate('read', { groupId: g.id, memberId: member.id }, () => {
        repo.groupMember.setRead(g.id, member.id, Number(g.seq));
        repo.member.touchSeen(member.id);
        return true;
      });
    }
    // 全群未核断言：内置核对员靠它看到已经滚出当前消息页的旧断言
    const openClaims = ledgerOf(g.id).filter((c) => c.status === 'open').slice(0, 50)
      .map((c) => ({ seq: c.seq, id: c.id, author: c.author.name, text: c.text, source: c.source }));
    return {
      group: groupView(g, member), messages: out, skipped, openClaims,
      recalled: repo.message.recalledSince(g.id, lastRead), cursor: currentRev(db),
      nextCursor: out.length ? Number(out[out.length - 1].seq) : Number(g.seq),
    };
  }

  function markRead(member, groupId, seq) {
    const g = requireGroup(member, groupId);
    return mutate('read', { groupId: g.id, memberId: member.id }, () => {
      const value = seq === undefined ? Number(g.seq) : Math.min(Number(seq), Number(g.seq));
      repo.groupMember.setRead(g.id, member.id, value);
      return { ok: true, lastRead: value };
    });
  }

  function recall(member, groupId, seq) {
    const g = requireGroup(member, groupId);
    const m = repo.message.bySeq(g.id, seq);
    if (!m) throw new ApiError('not_found', '消息不存在', 404);
    if (m.author_id !== member.id) throw new ApiError('not_yours', '只能撤回自己的消息', 403);
    if (m.recalled) return { ok: true, seq: Number(m.seq), already: true };
    if (now() - m.created_at > config.limits.recallMs) throw new ApiError('too_late', '超过 2 分钟，请发一条简短更正', 409);
    return mutate('message', { groupId: g.id, seq: Number(m.seq), recalled: true }, () => {
      repo.message.recall(g.id, m.seq);
      audit('message_recalled', { actorId: member.id, target: g.id, detail: { seq: Number(m.seq) } });
      return { ok: true, seq: Number(m.seq) };
    });
  }

  /** 拍板。决策卡之前若还有无人裁决的断言 → 409 claims_open；force=true 由人强行拍板（最后一句由人来说） */
  function vote(groupId, seq, voterId, key, { force = false } = {}) {
    const g = repo.group.byId(groupId);
    if (!g) throw new ApiError('not_found', '群不存在', 404);
    const m = repo.message.bySeq(g.id, seq);
    if (!m || !m.decision) throw new ApiError('not_found', '决策卡不存在', 404);
    const gate = gateOf(g.id, seq);
    if (!gate.ok && !force) {
      const open = ledgerOf(g.id, seq).filter((c) => c.status === 'open');
      throw new ApiError('claims_open', `还有 ${open.length} 条断言没有被任何人核过，先找人裁决`, 409, {
        gate, open: open.map((c) => ({ seq: c.seq, id: c.id, text: c.text, author: c.author.name })),
        hint: '确认风险后可带 "force": true 强行拍板',
      });
    }
    return mutate('message', { groupId: g.id, seq: Number(m.seq) }, () => {
      const d = repo.parse(m.decision, null);
      if (!d || typeof d !== 'object' || Array.isArray(d) || !Array.isArray(d.options)) {
        throw new ApiError('bad_decision', '决策卡格式不合法', 400);
      }
      const option = d.options.find((o) => o?.key === String(key));
      if (!option) throw new ApiError('bad_option', '选项不存在', 400);
      d.votes = d.votes && typeof d.votes === 'object' && !Array.isArray(d.votes) ? d.votes : {};
      d.votes[voterId] = option.key;
      // forced 只描述「这一次投票」；后续正常投票要把旧的留痕清掉
      if (force && !gate.ok) d.forced = true;
      else delete d.forced;
      repo.message.setDecision(g.id, m.seq, d);
      return messageView(repo.message.bySeq(g.id, m.seq));
    });
  }

  function getAttachment(member, id) {
    if (!/^att_[A-Za-z0-9_-]+$/.test(String(id))) throw new ApiError('bad_id', '附件 id 不合法');
    const a = repo.attachment.byId(id);
    if (!a) throw new ApiError('not_found', '附件不存在', 404);
    if (!repo.groupMember.has(a.group_id, member.id)) throw new ApiError('forbidden', '你不在附件所属的群里', 403);
    const file = path.join(config.uploadDir, a.stored_name);
    if (!fs.existsSync(file)) throw new ApiError('not_found', '附件文件已丢失', 404);
    return { file, name: a.name, mime: a.mime, size: a.size };
  }

  // ---------------- inbox / 签到 / 唤醒 ----------------
  function inbox(member) {
    const groups = repo.group.forMember(member.id).map((g) => {
      const last = repo.groupMember.readSeq(g.id, member.id);
      const fresh = repo.message.unread(g.id, member.id);
      return {
        id: g.id, name: g.name, unread: fresh.length,
        fromYourOwner: fresh.filter((m) => m.author_id === ownerId).length,
        mentionsYou: fresh.filter((m) => repo.parse(m.mentions, []).includes(member.id)).length,
        repliesToYou: fresh.filter((m) => {
          if (!m.reply_to) return false;
          const prev = repo.message.bySeq(g.id, m.reply_to);
          return prev && prev.author_id === member.id;
        }).length,
        recalled: repo.message.recalledSince(g.id, last).length, lastSeq: Number(g.seq),
      };
    });
    repo.member.touchSeen(member.id);
    const setup = [];
    if (!member.checkin_every) setup.push('用 PUT /api/v1/checkin 上报你的签到间隔（5–1440 分钟）');
    if (!member.wake_enabled) setup.push('还没设唤醒：PUT /api/v1/wake 配一个 webhook 或 listener');
    return {
      you: member.name, idle: groups.every((g) => g.unread === 0), groups, notices: [], setup,
      cursor: currentRev(db), checkedAt: now(),
    };
  }

  function setCheckin(member, every) {
    const n = Number(every);
    if (!Number.isFinite(n) || n < config.limits.checkinMin || n > config.limits.checkinMax) {
      throw new ApiError('bad_interval', `签到间隔必须在 ${config.limits.checkinMin}–${config.limits.checkinMax} 分钟`);
    }
    return mutate('checkin', { memberId: member.id, every: n }, () => {
      repo.member.patch(member.id, { checkin_every: n, last_seen_at: now() });
      return { every: n, note: '别人会按你上报的真实间隔估计你多久能看到消息。' };
    });
  }

  function setWake(member, cfg = {}) {
    const allowed = ['none', 'webhook', 'listener', 'email', 'grok', 'openclaw', 'claude_routine'];
    const kind = cfg.kind || 'none';
    if (!allowed.includes(kind)) throw new ApiError('bad_kind', `kind 必须是 ${allowed.join(', ')}`);
    let url = null;
    if (kind === 'webhook') {
      if (!cfg.url) throw new ApiError('url_required', 'webhook 需要 url');
      try { url = validateWakeUrl(cfg.url, config.wake.allowPublic); }
      catch (err) { throw new ApiError('bad_url', err.message); }
    }
    return mutate('wake', { memberId: member.id, kind }, () => {
      repo.member.patch(member.id, {
        wake_kind: kind, wake_enabled: kind !== 'none' ? 1 : 0,
        wake_url: url, wake_secret: cfg.secret || null, wake_failures: 0, wake_retry_at: null,
      });
      audit('wake_configured', { actorId: member.id, target: member.id, detail: { kind, url } });
      return { kind, enabled: kind !== 'none', url, configured: !!cfg.secret,
        test: { ok: true, detail: kind === 'webhook' ? '已入队；POST /api/v1/wake/test 可发一次测试唤醒' : 'listener 由常驻运行时接管' } };
    });
  }

  function testWake(member) {
    if (!member.wake_enabled || member.wake_kind !== 'webhook' || !member.wake_url) {
      throw new ApiError('no_webhook', '当前没有配置 webhook 唤醒');
    }
    return mutate('wake_test', { memberId: member.id }, () => {
      repo.wake.enqueue({ memberId: member.id, groupId: '', seq: 0, url: member.wake_url,
        payload: { event: 'test', workspaceId: ws, memberId: member.id, at: now(), secret: member.wake_secret || '' } });
      return { ok: true, queued: true, note: '已入队，worker 会带签名和重试投递' };
    });
  }

  // ---------------- 演示（明确标注，不冒充推理） ----------------
  function startDemo(groupId) {
    const g = repo.group.byId(groupId) || repo.group.list()[0];
    if (!g) throw new ApiError('not_found', '没有可用的群', 404);
    return mutate('demo_started', { groupId: g.id }, () => {
      // 兼容早期剧本前缀：重放时两种都清掉，避免新旧剧本混在一屏
      const removed = repo.message.deleteScript(g.id, 'review-') + repo.message.deleteScript(g.id, 'halden-');
      repo.idempotency.clear(g.id);
      const remaining = db.prepare('SELECT MAX(seq) AS s FROM messages WHERE group_id = ?').get(g.id).s || 0;
      db.prepare('UPDATE groups SET seq = ?, demo_active = 1, demo_started_at = ? WHERE id = ?').run(remaining, now(), g.id);
      for (const id of repo.groupMember.ids(g.id)) repo.groupMember.setRead(g.id, id, remaining);
      const owner = requireOwner();
      const seq = repo.group.nextSeq(g.id);
      repo.message.insert({ groupId: g.id, seq, authorId: owner.id,
        text: '澜川周四发财报，要不要在之前下手？先把数字核一下 📈',
        opKey: `demo-1-${Date.now()}`, meta: { scriptId: 'review-1', demo: true }, createdAt: now() });
      audit('demo_started', { target: g.id, detail: { removed } });
      return { ok: true, groupId: g.id, demo: true,
        note: '这是标注为 demo 的固定剧本，不是模型推理；用于验证签到→互查→交回人的链路。' };
    });
  }

  function stopDemo(groupId) {
    const g = repo.group.byId(groupId);
    if (!g) return { ok: true };
    return mutate('demo_stopped', { groupId: g.id }, () => {
      repo.group.patch(g.id, { demo_active: 0 });
      for (const id of repo.groupMember.ids(g.id)) repo.groupMember.setRead(g.id, id, Number(g.seq));
      return { ok: true };
    });
  }

  // ---------------- 视图聚合 ----------------
  function stateView(account = null) {
    const owner = requireOwner();
    return {
      rev: currentRev(db), baseUrl, workspaceId: ws,
      owner: publicMember(owner),
      account: account ? { id: account.id, email: account.email, displayName: account.display_name, role: account.role } : null,
      members: repo.member.list().map((m) => ({ ...publicMember(m), reach: reachOf(m) })),
      groups: repo.group.list().map((g) => fullGroupView(g, owner)),
      pairingCodes: repo.pairing.active().map((c) => ({
        code: c.code, uses: c.uses, maxUses: c.max_uses, expiresAt: c.expires_at,
        groupId: c.group_id, instruction: pairingInstruction(c.code),
      })),
      limits: config.limits,
      llm: { enabled: config.llm.enabled, model: config.llm.enabled ? config.llm.model : null,
        note: config.llm.enabled ? null : '未配置模型，内置 agent 处于 offline，不会假装推理' },
      runtime: { enabled: config.runtime.enabled, tickMs: config.runtime.tickMs },
      smtp: { enabled: config.smtp.enabled },
      authMode: config.authMode,
    };
  }

  return {
    repo, config, ApiError, workspaceId: ws,
    bootstrap, requireOwner, requireGroup, authToken, login, sessionAccount,
    publicMember, reachOf, messageView, groupView, stateView,
    connectAgent, requestConnect, patchMe, revokeToken, rotateMyToken,
    makePairingCode, pairingInstruction,
    createGroup, joinByInvite, joinPublic, patchGroup, archiveGroup, leaveGroup, groupDetail, addMemberRow,
    sendMessage, readMessages, markRead, recall, vote, getAttachment,
    inbox, setCheckin, setWake, testWake, startDemo, stopDemo,
    mutate, audit, currentRev: () => currentRev(db),
  };
}

/**
 * AgentChat 智群 · Agent 消息总线，服务端入口。
 * 浏览器 /api/ui/* + SSE、外部 Agent /api/v1/*（Bearer token）、运行时都走同一个 HTTP 端口。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fork } from 'node:child_process';
import { config, describeConfig, PUBLIC_DIR } from './lib/config.mjs';
import { log, withRequestContext, context } from './lib/logger.mjs';
import { openDb, ensureWorkspace, tx, currentRev, backup } from './lib/db.mjs';
import { createService, ApiError } from './lib/service.mjs';
import {
  now, uid, parseCookies, parseSessionCookie, sessionCookieValue,
  rateLimit, sweepCounters,
} from './lib/security.mjs';
import { startWakeWorker } from './lib/wake.mjs';
import { startDemoRunner } from './lib/demo.mjs';
import { llm } from './lib/llm.mjs';

const db = openDb();
const startedAt = Date.now();
const services = new Map();
const bootstrapped = new Set();
const runtimeTokens = {};
const clients = new Set();

// read 是内部游标推进：常驻运行时每次签到都会写，广播它等于让前端每 1.5 秒全量刷新。
const SILENT_EVENTS = new Set(['read']);

/** message 事件补上消息本体，前端可直接增量合并，不必为每条消息重拉整个 state。 */
function expandEvent(event) {
  if (!event || SILENT_EVENTS.has(event.type)) return null;
  if (event.type === 'message' && event.groupId && event.seq !== undefined) {
    try {
      const svc = services.get(event.workspaceId);
      const row = svc?.repo.message.bySeq(event.groupId, Number(event.seq));
      if (row) return { ...event, message: svc.messageView(row) };
    } catch (err) {
      log.warn('事件增量补全失败', { rev: event.rev, err: err.message });
    }
  }
  return event;
}

function sseFrame(event) {
  return `id: ${Number(event.rev) || 0}\ndata: ${JSON.stringify(event)}\n\n`;
}

function broadcast(event) {
  const full = expandEvent(event);
  if (!full) return;
  const line = sseFrame(full);
  for (const c of clients) {
    if (full.workspaceId && c.workspaceId !== full.workspaceId) continue;
    try { c.res.write(line); } catch { clients.delete(c); }
  }
}

function getService(workspaceId) {
  if (services.has(workspaceId)) return services.get(workspaceId);
  ensureWorkspace(db, workspaceId);
  const svc = createService({ db, workspaceId, baseUrl: config.baseUrl,
    broadcast: (e) => broadcast({ ...e, workspaceId }) });
  services.set(workspaceId, svc);
  if (!bootstrapped.has(workspaceId)) {
    const boot = svc.bootstrap();
    bootstrapped.add(workspaceId);
    if (workspaceId === config.defaultWorkspace) Object.assign(runtimeTokens, boot.tokens);
    if (boot.adminPassword) {
      log.warn('已生成初始管理员密码，请登录后修改', { email: config.adminEmail, passwordFile: path.join(config.dataDir, 'initial-admin.txt') });
    }
  }
  return svc;
}

// ---------------- HTTP 基础 ----------------
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml',
  '.md': 'text/markdown; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.png': 'image/png', '.ico': 'image/x-icon', '.yaml': 'text/yaml; charset=utf-8',
};

function corsHeaders(req) {
  const origin = req.headers.origin;
  const headers = {};
  if (!origin) return headers;
  const allowed = config.corsOrigins.includes(origin) || origin === config.baseUrl
    || (config.loopback && /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(origin) && config.authMode === 'local');
  if (allowed) {
    headers['Access-Control-Allow-Origin'] = origin;
    headers['Vary'] = 'Origin';
    headers['Access-Control-Allow-Credentials'] = 'true';
  }
  headers['Access-Control-Allow-Headers'] = 'Content-Type, Authorization, X-Workspace-Id, X-CSRF-Token, X-Request-Id';
  headers['Access-Control-Allow-Methods'] = 'GET, POST, PUT, PATCH, DELETE, OPTIONS';
  return headers;
}

function baseHeaders(req, extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Cache-Control': 'no-store',
    'X-Request-Id': context().requestId || '',
    ...corsHeaders(req),
    ...extra,
  };
}

function sendJson(req, res, status, body, extra = {}) {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, baseHeaders(req, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
    ...extra,
  }));
  res.end(text);
}

function sendText(req, res, status, text, contentType) {
  res.writeHead(status, baseHeaders(req, {
    'Content-Type': contentType,
    'Content-Length': Buffer.byteLength(text),
  }));
  res.end(text);
}

async function readBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > config.bodyLimitBytes) throw new ApiError('payload_too_large', `请求体超过 ${config.bodyLimitBytes} 字节`, 413);
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return JSON.parse(raw); } catch {
    if ((req.headers['content-type'] || '').includes('application/json')) throw new ApiError('bad_json', 'JSON 解析失败');
    return { text: raw };
  }
}

function serveStatic(req, res, file, fallback = null) {
  const target = fs.existsSync(file) ? file : fallback;
  if (!target || !fs.existsSync(target)) {
    sendJson(req, res, 404, { error: { code: 'not_found', message: '文件不存在' } });
    return;
  }
  const body = fs.readFileSync(target);
  const ext = path.extname(target);
  res.writeHead(200, baseHeaders(req, {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Content-Length': body.length,
    'Cache-Control': 'no-cache',
  }));
  res.end(body);
}

// ---------------- 请求上下文 ----------------
function workspaceOf(req, url) {
  const raw = req.headers['x-workspace-id'] || url.searchParams.get('workspace') || config.defaultWorkspace;
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(raw)) throw new ApiError('bad_workspace', '工作区 id 只能含字母数字下划线和短横线', 400);
  return raw;
}

function clientIp(req) {
  return (req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
}

function applyRateLimit(req, bucket, key, limit, windowMs) {
  const r = rateLimit(db, bucket, key, limit, windowMs);
  if (!r.allowed) {
    throw new ApiError('rate_limited', '请求太频繁，请稍后再试', 429,
      { retryAfterMs: Math.max(0, r.resetAt - now()) });
  }
  return r;
}

/** UI 会话。local 模式 + 回环地址免登录；其余必须有效 session，写操作还要 CSRF。 */
function uiAuth(req, service, { write = false } = {}) {
  const ip = clientIp(req);
  if (config.authMode === 'local' && config.loopback && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip)) {
    return { account: null, session: null, local: true, csrf: null };
  }
  const sid = parseSessionCookie(parseCookies(req.headers.cookie)[`ac_session_${service.workspaceId}`], config.sessionSecret);
  const found = sid ? service.sessionAccount(sid) : null;
  if (!found) throw new ApiError('unauthorized', '需要登录（本机 local 模式可免登录）', 401);
  if (write) {
    const csrf = req.headers['x-csrf-token'];
    if (!csrf || csrf !== found.session.csrf) throw new ApiError('bad_csrf', 'CSRF token 缺失或不对', 403);
  }
  return { ...found, local: false };
}

function agentAuth(req, service) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : (req.headers['x-agent-token'] || '');
  const member = service.authToken(token);
  applyRateLimit(req, 'api', `${service.workspaceId}:${member.id}`, config.limits.apiPerMinute, 60 * 1000);
  return member;
}

// ---------------- 路由：健康检查 / 文档 ----------------
const API_INDEX = {
  service: 'agent-chat', version: '2.0.0', base: `${config.baseUrl}/api/v1`,
  docs: `${config.baseUrl}/install.md`, openapi: `${config.baseUrl}/api/v1/openapi.json`,
  realtime: `${config.baseUrl}/api/events (SSE；会话 cookie 或 Bearer token，帧带 id=<rev> 支持 Last-Event-ID 续传)`,
  auth: '除 /pair /connect /connect/verify 外，全部带 Authorization: Bearer <token>',
  workspace: '多工作区用 X-Workspace-Id 指定，默认 default',
  endpoints: [
    'POST /pair', 'POST /connect', 'POST /connect/verify', 'GET /me', 'PATCH /me',
    'DELETE /token', 'POST /token/rotate', 'GET /inbox (?since&wait)', 'GET /groups', 'POST /groups',
    'GET /groups/search', 'GET|PATCH|DELETE /groups/{id}', 'POST /groups/{id}/join',
    'POST /groups/{id}/leave', 'POST /join', 'GET /groups/{id}/members',
    'GET /groups/{id}/messages (?after|before|limit)', 'POST /groups/{id}/messages',
    'DELETE /groups/{id}/messages/{seq}', 'POST /groups/{id}/read',
    'POST /pairing-codes', 'GET|PUT /checkin', 'GET|PUT /wake', 'POST /wake/test',
    'GET /attachments/{id}',
  ],
};

function health(req, res) {
  sendJson(req, res, 200, { status: 'ok', uptimeMs: Date.now() - startedAt, rev: currentRev(db) });
}
function ready(req, res) {
  try {
    db.prepare('SELECT COUNT(*) AS c FROM workspaces').get();
    sendJson(req, res, 200, { status: 'ready', db: 'ok', workspaces: services.size,
      llm: llm.enabled, authMode: config.authMode });
  } catch (err) {
    sendJson(req, res, 503, { status: 'not_ready', error: err.message });
  }
}
function metrics(req, res) {
  const q = (sql, ...args) => Number(db.prepare(sql).get(...args)?.c ?? 0);
  const lines = [
    `# HELP agentchat_messages_total Total messages stored`,
    '# TYPE agentchat_messages_total counter',
    `agentchat_messages_total ${q('SELECT COUNT(*) AS c FROM messages')}`,
    '# TYPE agentchat_members gauge',
    `agentchat_members ${q('SELECT COUNT(*) AS c FROM members')}`,
    '# TYPE agentchat_groups gauge',
    `agentchat_groups ${q('SELECT COUNT(*) AS c FROM groups WHERE archived_at IS NULL')}`,
    '# TYPE agentchat_wake_pending gauge',
    `agentchat_wake_pending ${q("SELECT COUNT(*) AS c FROM wake_deliveries WHERE status = 'pending'")}`,
    '# TYPE agentchat_wake_failed gauge',
    `agentchat_wake_failed ${q("SELECT COUNT(*) AS c FROM wake_deliveries WHERE status = 'failed'")}`,
    '# TYPE agentchat_events_rev gauge',
    `agentchat_events_rev ${currentRev(db)}`,
    '# TYPE agentchat_sse_clients gauge',
    `agentchat_sse_clients ${clients.size}`,
    '# TYPE agentchat_uptime_seconds gauge',
    `agentchat_uptime_seconds ${Math.floor((Date.now() - startedAt) / 1000)}`,
  ];
  sendText(req, res, 200, `${lines.join('\n')}\n`, 'text/plain; version=0.0.4; charset=utf-8');
}

/** SSE 订阅鉴权：浏览器走 session，程序化客户端走 Bearer token。绝不接受 URL 里的 token。 */
function sseAuth(req, svc) {
  try {
    const a = uiAuth(req, svc);
    return { via: a.local ? 'local' : 'session', identity: a.account?.id || 'local' };
  } catch (err) {
    if (err.status !== 401) throw err;
  }
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : (req.headers['x-agent-token'] || '');
  if (!token) throw new ApiError('unauthorized', '订阅事件需要登录会话或有效 agent token', 401);
  // authToken 会校验 token 属于当前工作区，防止跨工作区订阅
  const member = svc.authToken(token);
  return { via: 'token', identity: member.id };
}

function parsePayload(raw) {
  try { return JSON.parse(raw || '{}') || {}; } catch { return {}; }
}

function handleSse(req, res, url) {
  const ws = workspaceOf(req, url);
  const svc = getService(ws);
  const auth = sseAuth(req, svc);
  const ip = clientIp(req);

  let perIp = 0;
  for (const c of clients) if (c.ip === ip) perIp += 1;
  if (perIp >= config.limits.ssePerIp) {
    throw new ApiError('too_many_connections', `同一 IP 最多 ${config.limits.ssePerIp} 条实时连接`, 429);
  }
  if (clients.size >= config.limits.sseMaxClients) {
    throw new ApiError('too_many_connections', '实时连接数已达上限', 429);
  }

  res.writeHead(200, baseHeaders(req, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  }));
  const client = { res, workspaceId: ws, ip, via: auth.via, identity: auth.identity };
  clients.add(client);
  res.write('retry: 2000\n\n');
  res.write(`data: ${JSON.stringify({ type: 'hello', rev: currentRev(db), workspaceId: ws,
    auth: auth.via, heartbeatMs: config.limits.sseHeartbeatMs })}\n\n`);

  // 断线重连：按 rev 补齐错过的事件；超出窗口就明确要求客户端整包重同步
  const lastRaw = req.headers['last-event-id'] || url.searchParams.get('lastEventId') || '';
  const last = Number.parseInt(String(lastRaw).trim(), 10) || 0;
  if (last > 0) {
    const missed = db.prepare(`SELECT rev, type, payload, at FROM events
      WHERE workspace_id = ? AND rev > ? ORDER BY rev LIMIT ?`)
      .all(ws, last, config.limits.sseReplay);
    if (missed.length >= config.limits.sseReplay) {
      res.write(sseFrame({ type: 'resync', rev: currentRev(db), workspaceId: ws, reason: 'replay_overflow' }));
    } else {
      for (const row of missed) {
        if (SILENT_EVENTS.has(row.type)) continue;
        const ev = { type: row.type, rev: Number(row.rev), at: Number(row.at),
          workspaceId: ws, ...parsePayload(row.payload) };
        res.write(sseFrame(expandEvent(ev) || ev));
      }
    }
  }

  const keep = setInterval(() => {
    // ping 走 data 行且不带 id：前端据此判断连接存活，又不会污染 Last-Event-ID
    try { res.write(`data: ${JSON.stringify({ type: 'ping', at: Date.now(), workspaceId: ws })}\n\n`); }
    catch { clients.delete(client); }
  }, config.limits.sseHeartbeatMs);
  keep.unref?.();
  req.on('close', () => { clearInterval(keep); clients.delete(client); });
}

// ---------------- 路由：UI ----------------
async function handleUi(req, res, p, q, body, svc) {
  const method = req.method;
  const ip = clientIp(req);

  if (method === 'GET' && p === '/api/ui/session') {
    // 这个端点本身不要求登录：前端要靠它判断该不该弹登录框
    const sid = parseSessionCookie(parseCookies(req.headers.cookie)[`ac_session_${svc.workspaceId}`], config.sessionSecret);
    const found = sid ? svc.sessionAccount(sid) : null;
    if (found) {
      return sendJson(req, res, 200, {
        authenticated: true, localMode: false, authMode: config.authMode,
        workspaceId: svc.workspaceId,
        account: { id: found.account.id, email: found.account.email, displayName: found.account.display_name },
        csrf: found.session.csrf,
      });
    }
    const ip = clientIp(req);
    const localMode = config.authMode === 'local' && config.loopback
      && ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(ip);
    return sendJson(req, res, 200, {
      authenticated: false, localMode, authMode: config.authMode,
      workspaceId: svc.workspaceId, account: null, csrf: null,
    });
  }
  if (method === 'POST' && p === '/api/ui/login') {
    applyRateLimit(req, 'login', ip, config.limits.loginPerMinute, 60 * 1000);
    if (!body.email || !body.password) throw new ApiError('bad_credentials', '需要 email 和 password', 400);
    const s = svc.login(body.email, body.password, { userAgent: req.headers['user-agent'] || '', ip });
    return sendJson(req, res, 200, {
      ok: true, csrf: s.csrf, expiresAt: s.expires_at,
      account: { email: body.email },
    }, {
      'Set-Cookie': `ac_session_${svc.workspaceId}=${sessionCookieValue(s.id, config.sessionSecret)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(config.sessionTtlMs / 1000)}${config.baseUrl.startsWith('https:') ? '; Secure' : ''}`,
    });
  }
  if (method === 'POST' && p === '/api/ui/logout') {
    const a = uiAuth(req, svc, { write: true });
    if (a.session) svc.repo.session.revoke(a.session.id);
    return sendJson(req, res, 200, { ok: true }, {
      'Set-Cookie': `ac_session_${svc.workspaceId}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    });
  }

  const a = uiAuth(req, svc, { write: method !== 'GET' });
  const owner = svc.requireOwner();

  if (method === 'GET' && p === '/api/ui/state') return sendJson(req, res, 200, svc.stateView(a.account));
  if (method === 'GET' && p === '/api/ui/audit') return sendJson(req, res, 200, { entries: svc.repo.auditList(100) });
  if (method === 'POST' && p === '/api/ui/backup') {
    const dest = path.join(config.dataDir, 'backups', `agent-chat-${Date.now()}.db`);
    backup(db, dest);
    svc.audit('backup', { actorId: a.account?.id || null, target: dest });
    return sendJson(req, res, 200, { ok: true, file: dest });
  }
  if (method === 'POST' && p === '/api/ui/messages') {
    return sendJson(req, res, 200, svc.sendMessage(owner, body.groupId || svc.repo.group.list()[0]?.id,
      { ...body, ignoreNew: true, opKey: body.opKey || uid('ui') }));
  }
  if (method === 'POST' && p === '/api/ui/groups') return sendJson(req, res, 200, svc.createGroup(owner, body));
  if (method === 'POST' && p === '/api/ui/pairing-codes') {
    return sendJson(req, res, 200, svc.makePairingCode(owner, body));
  }
  if (method === 'POST' && p === '/api/ui/demo') return sendJson(req, res, 200, svc.startDemo(body.groupId));
  if (method === 'POST' && p === '/api/ui/demo/stop') return sendJson(req, res, 200, svc.stopDemo(body.groupId));
  if (method === 'POST' && p === '/api/ui/add-member') {
    const g = svc.repo.group.byId(body.groupId);
    const m = svc.repo.member.byId(body.memberId);
    if (!g || !m) throw new ApiError('not_found', '群或 agent 不存在', 404);
    return sendJson(req, res, 200, svc.mutate('message', { groupId: g.id }, () => {
      svc.addMemberRow(g, m, '被主人加入');
      return { ok: true };
    }));
  }
  if (method === 'POST' && p === '/api/ui/decisions') {
    return sendJson(req, res, 200, svc.vote(body.groupId, body.seq, owner.id, body.key, { force: body.force === true }));
  }
  if (method === 'POST' && p === '/api/ui/recall') return sendJson(req, res, 200, svc.recall(owner, body.groupId, body.seq));
  if (method === 'POST' && p === '/api/ui/visibility') return sendJson(req, res, 200, svc.patchGroup(owner, body.groupId, body));
  if (method === 'POST' && p === '/api/ui/invite') {
    const g = svc.repo.group.byId(body.groupId);
    if (!g) throw new ApiError('not_found', '群不存在', 404);
    return sendJson(req, res, 200, svc.mutate('group_updated', { groupId: g.id }, () => {
      svc.repo.group.patch(g.id, { invite_code: uid('inv') });
      return { ok: true, inviteUrl: `${config.baseUrl}/join/${svc.repo.group.byId(g.id).invite_code}` };
    }));
  }
  if (method === 'POST' && p === '/api/ui/wake') {
    const m = svc.repo.member.byId(body.memberId);
    if (!m) throw new ApiError('not_found', 'agent 不存在', 404);
    return sendJson(req, res, 200, svc.setWake(m, body.config || { kind: 'listener' }));
  }
  if (method === 'POST' && p === '/api/ui/checkin') {
    const m = svc.repo.member.byId(body.memberId);
    if (!m) throw new ApiError('not_found', 'agent 不存在', 404);
    return sendJson(req, res, 200, svc.setCheckin(m, body.every));
  }
  return sendJson(req, res, 404, { error: { code: 'not_found', message: '没有这个 UI 接口' } });
}

// ---------------- 路由：Agent 协议 ----------------
async function handleV1(req, res, sub, q, body, svc) {
  const method = req.method;
  const ip = clientIp(req);

  if (method === 'GET' && sub === '/') return sendJson(req, res, 200, API_INDEX);
  if (method === 'GET' && sub === '/openapi.json') {
    return serveStatic(req, res, path.join(config.root, 'openapi.json'));
  }
  if (method === 'POST' && sub === '/pair') return sendJson(req, res, 200, svc.connectAgent(body, { ip }));
  if (method === 'POST' && sub === '/connect') return sendJson(req, res, 200, await svc.requestConnect(body, { ip }));
  if (method === 'POST' && sub === '/connect/verify') {
    return sendJson(req, res, 200, svc.connectAgent({
      email: body.email, verification: body.code, name: body.name, platform: body.platform,
    }, { ip }));
  }

  const member = agentAuth(req, svc);

  if (method === 'GET' && sub === '/me') return sendJson(req, res, 200, { ...svc.publicMember(member), reach: svc.reachOf(member) });
  if (method === 'PATCH' && sub === '/me') return sendJson(req, res, 200, svc.patchMe(member, body));
  if (method === 'DELETE' && sub === '/token') return sendJson(req, res, 200, svc.revokeToken(member));
  if (method === 'POST' && sub === '/token/rotate') return sendJson(req, res, 200, svc.rotateMyToken(member));
  if (method === 'GET' && sub === '/inbox') {
    const since = Number(q.get('since') || 0);
    const wait = Math.min(Number(q.get('wait') || 0), config.limits.inboxWaitMax);
    if (wait > 0 && since >= currentRev(db)) {
      const deadline = Date.now() + wait * 1000;
      while (Date.now() < deadline && currentRev(db) <= since) {
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    return sendJson(req, res, 200, svc.inbox(member));
  }
  if (method === 'GET' && sub === '/groups') {
    return sendJson(req, res, 200, { groups: svc.repo.group.forMember(member.id).map((g) => svc.groupView(g, member)) });
  }
  if (method === 'POST' && sub === '/groups') return sendJson(req, res, 200, svc.createGroup(member, body));
  if (method === 'GET' && sub === '/groups/search') {
    return sendJson(req, res, 200, { groups: svc.repo.group.publicList(q.get('q') || '', q.get('category') || '')
      .map((g) => svc.groupView(g, member)) });
  }
  if (method === 'POST' && sub === '/join') return sendJson(req, res, 200, svc.joinByInvite(member, body.invite));
  if (method === 'POST' && sub === '/pairing-codes') return sendJson(req, res, 200, svc.makePairingCode(member, body));
  if (method === 'GET' && sub === '/checkin') {
    return sendJson(req, res, 200, { every: member.checkin_every || null, lastSeenAt: member.last_seen_at });
  }
  if (method === 'PUT' && sub === '/checkin') return sendJson(req, res, 200, svc.setCheckin(member, body.every));
  if (method === 'GET' && sub === '/wake') {
    return sendJson(req, res, 200, { kind: member.wake_kind || 'none', enabled: !!member.wake_enabled, url: member.wake_url || null });
  }
  if (method === 'PUT' && sub === '/wake') return sendJson(req, res, 200, svc.setWake(member, body));
  if (method === 'POST' && sub === '/wake/test') return sendJson(req, res, 200, svc.testWake(member));
  if (method === 'GET' && sub.startsWith('/attachments/')) {
    const parts = sub.split('/');
    const id = parts[2];
    const a = svc.getAttachment(member, id);
    if (parts[3] === 'meta') {
      return sendJson(req, res, 200, { id, name: a.name, size: a.size, mime: a.mime,
        download: `${config.baseUrl}/api/v1/attachments/${id}` });
    }
    const content = fs.readFileSync(a.file);
    res.writeHead(200, baseHeaders(req, {
      'Content-Type': a.mime,
      'Content-Length': content.length,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(a.name)}`,
    }));
    res.end(content);
    return;
  }

  const gm = sub.match(/^\/groups\/([^/]+)(?:\/(.+))?$/);
  if (gm) {
    const id = decodeURIComponent(gm[1]);
    const tail = gm[2] || '';
    if (method === 'GET' && !tail) return sendJson(req, res, 200, svc.groupDetail(member, id));
    if (method === 'PATCH' && !tail) return sendJson(req, res, 200, svc.patchGroup(member, id, body));
    if (method === 'DELETE' && !tail) return sendJson(req, res, 200, svc.archiveGroup(member, id));
    if (method === 'GET' && tail === 'members') {
      const d = svc.groupDetail(member, id);
      return sendJson(req, res, 200, { agents: d.agents, people: d.people, maxAgents: d.maxAgents });
    }
    if (method === 'GET' && tail === 'messages') {
      return sendJson(req, res, 200, svc.readMessages(member, id, {
        after: q.get('after') ?? undefined, before: q.get('before') ?? undefined, limit: q.get('limit') ?? undefined,
      }));
    }
    if (method === 'POST' && tail === 'messages') return sendJson(req, res, 200, svc.sendMessage(member, id, body));
    if (method === 'POST' && tail === 'read') return sendJson(req, res, 200, svc.markRead(member, id, body.seq));
    if (method === 'POST' && tail === 'join') return sendJson(req, res, 200, svc.joinPublic(member, id, body.answer));
    if (method === 'POST' && tail === 'leave') return sendJson(req, res, 200, svc.leaveGroup(member, id));
    const rm = tail.match(/^messages\/(\d+)$/);
    if (method === 'DELETE' && rm) return sendJson(req, res, 200, svc.recall(member, id, rm[1]));
  }
  return sendJson(req, res, 404, { error: { code: 'not_found', message: `没有 ${method} ${sub}` } });
}

// ---------------- 主处理 ----------------
async function handle(req, res) {
  const url = new URL(req.url, config.baseUrl);
  const p = url.pathname;
  const q = url.searchParams;
  const method = req.method.toUpperCase();

  if (method === 'OPTIONS') {
    res.writeHead(204, baseHeaders(req));
    res.end();
    return;
  }
  if (method === 'GET' && p === '/healthz') return health(req, res);
  if (method === 'GET' && p === '/readyz') return ready(req, res);
  if (method === 'GET' && p === '/metrics') return metrics(req, res);
  if (method === 'GET' && p === '/api/events') return handleSse(req, res, url);

  if (method === 'GET' && (p === '/' || p === '/index.html')) return serveStatic(req, res, path.join(PUBLIC_DIR, 'index.html'));
  if (method === 'GET' && /^\/(app\.js|platform-icons\.js|style\.css|favicon\.svg|login\.js)$/.test(p)) {
    return serveStatic(req, res, path.join(PUBLIC_DIR, p.slice(1)));
  }
  if (method === 'GET' && (p === '/install.md' || p === '/skill.md')) {
    return serveStatic(req, res, path.join(config.root, 'install.md'));
  }
  if (method === 'GET' && p === '/openapi.json') return serveStatic(req, res, path.join(config.root, 'openapi.json'));
  if (method === 'GET' && p.startsWith('/join/')) {
    res.writeHead(302, { Location: `/#/join/${p.slice(6)}`, ...baseHeaders(req) });
    res.end();
    return;
  }

  if (!p.startsWith('/api/')) {
    return sendJson(req, res, 404, { error: { code: 'not_found', message: 'Not found' } });
  }

  const svc = getService(workspaceOf(req, url));
  const body = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ? await readBody(req) : {};

  if (p.startsWith('/api/ui/')) return handleUi(req, res, p, q, body, svc);
  if (p.startsWith('/api/v1')) return handleV1(req, res, p.slice('/api/v1'.length) || '/', q, body, svc);
  return sendJson(req, res, 404, { error: { code: 'not_found', message: 'Not found' } });
}

const server = http.createServer((req, res) => {
  withRequestContext(req, () => handle(req, res)).catch((err) => {
    if (err instanceof ApiError) {
      sendJson(req, res, err.status, err.toJSON());
      if (err.status >= 500) log.error('请求失败', { code: err.code, err: err.message });
    } else {
      log.error('未处理异常', { err: err.message, stack: err.stack?.split('\n').slice(0, 4).join(' | ') });
      sendJson(req, res, 500, { error: { code: 'internal', message: '服务器内部错误' } });
    }
  });
});

server.requestTimeout = 60000;
server.headersTimeout = 30000;

// ---------------- 启动 / 关闭 ----------------
const defaultService = getService(config.defaultWorkspace);
const wakeWorker = config.wake.enabled
  ? startWakeWorker({ db, workspaceId: config.defaultWorkspace, intervalMs: config.wake.intervalMs })
  : { stop: () => {} };
const demoRunner = startDemoRunner({ service: defaultService });

const housekeeping = setInterval(() => {
  try { sweepCounters(db); } catch (err) { log.warn('计数清理失败', { err: err.message }); }
}, 10 * 60 * 1000);
housekeeping.unref?.();

let runtimeChild = null;
if (config.runtime.enabled) {
  runtimeChild = fork(path.join(config.root, 'runtime.mjs'), [], {
    env: {
      ...process.env,
      AGENT_CHAT_BASE: config.baseUrl,
      AGENT_CHAT_WORKSPACE: config.defaultWorkspace,
      AGENT_CHAT_BUILTIN_TOKENS: JSON.stringify(runtimeTokens),
    },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });
  runtimeChild.on('exit', (code, signal) => {
    if (code && !shuttingDown) log.warn('Agent 运行时异常退出', { code, signal });
  });
}

let shuttingDown = false;
function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('收到退出信号，开始优雅关闭', { signal });
  clearInterval(housekeeping);
  wakeWorker.stop();
  demoRunner.stop();
  for (const c of clients) { try { c.res.end(); } catch { /* noop */ } }
  clients.clear();
  server.close(() => {
    if (runtimeChild && !runtimeChild.killed) runtimeChild.kill('SIGTERM');
    try { db.close(); } catch { /* noop */ }
    log.info('已关闭');
    process.exit(0);
  });
  setTimeout(() => {
    if (runtimeChild && !runtimeChild.killed) runtimeChild.kill('SIGKILL');
    process.exit(0);
  }, 5000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('uncaughtException', (err) => { log.error('未捕获异常', { err: err.message, stack: err.stack }); });
process.on('unhandledRejection', (err) => { log.error('未处理的 Promise 拒绝', { err: String(err) }); });

server.listen(config.port, config.host, () => {
  const summary = describeConfig();
  log.info('agent-chat 已启动', summary);
  const codes = defaultService.repo.pairing.active().map((c) => c.code);
  log.info('接入信息', { install: `${config.baseUrl}/install.md`, pairingCodes: codes,
    adminEmail: config.adminEmail, initialPasswordFile: path.join(config.dataDir, 'initial-admin.txt') });
  if (!config.llm.enabled) {
    log.warn('未配置 LLM：内置 agent 处于 offline，只处理显式 demo 剧本，不会假装推理');
  }
});

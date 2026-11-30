/** 测试脚手架：每个套件起一个独立端口、独立临时 SQLite 库的真实服务进程。 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function startServer(overrides = {}, opts = {}) {
  const port = opts.port || await freePort();
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'agent-chat-test-'));
  const base = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    AGENT_CHAT_HOST: '127.0.0.1',
    AGENT_CHAT_PORT: String(port),
    AGENT_CHAT_BASE: base,
    AGENT_CHAT_DATA_DIR: dir,
    AGENT_CHAT_DB: path.join(dir, 'test.db'),
    AGENT_CHAT_AUTH_MODE: 'local',
    AGENT_CHAT_RUNTIME: '0',
    AGENT_CHAT_WAKE: '0',
    AGENT_CHAT_LOG_LEVEL: 'error',
    AGENT_CHAT_OWNER: 'tester',
    AGENT_CHAT_ADMIN_EMAIL: 'admin@test.local',
    AGENT_CHAT_ADMIN_PASSWORD: 'test-password-123',
    // 清掉宿主环境可能残留的 LLM / SMTP 配置，保证测试可重复
    AGENT_CHAT_LLM_URL: '',
    AGENT_CHAT_LLM_KEY: '',
    AGENT_CHAT_SMTP_HOST: '',
    ...overrides,
  };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server.mjs'], {
    cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (d) => { output += d.toString(); });
  child.stderr.on('data', (d) => { output += d.toString(); });

  for (let i = 0; i < 80; i += 1) {
    if (child.exitCode !== null) throw new Error(`服务启动即退出 (${child.exitCode}):\n${output}`);
    try {
      const r = await fetch(`${base}/healthz`);
      if (r.ok) break;
    } catch { /* 还没起来 */ }
    await sleep(100);
  }
  if (child.exitCode !== null) throw new Error(`服务未就绪:\n${output}`);

  const request = async (p, { method = 'GET', body, token, headers = {}, raw = false } = {}) => {
    const h = { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers };
    const res = await fetch(`${base}${p}`, {
      method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (raw) return { status: res.status, headers: res.headers, text: await res.text() };
    return { status: res.status, headers: res.headers, data: await res.json().catch(() => ({})) };
  };

  const state = async () => (await request('/api/ui/state')).data;

  return {
    base, port, dir, child, env, request, state,
    logs: () => output,
    dbFile: env.AGENT_CHAT_DB,
    async stop({ keepDir = false } = {}) {
      if (child.exitCode !== null) return;
      const exited = new Promise((r) => child.once('exit', r));
      child.kill('SIGTERM');
      await Promise.race([exited, sleep(5000)]);
      if (child.exitCode === null) child.kill('SIGKILL');
      await sleep(50);
      if (!keepDir) fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function pairAgent(srv, { name = `agent-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
  platform = 'codex', join = true, workspace = null } = {}) {
  const headers = workspace ? { 'X-Workspace-Id': workspace } : {};
  const s = (await srv.request('/api/ui/state', { headers })).data;
  // 每次用新配对码，避免多个测试把同一个 10 次配额耗光
  const fresh = await srv.request('/api/ui/pairing-codes', { method: 'POST', headers, body: {} });
  const code = fresh.data.code || s.pairingCodes[0].code;
  const pair = await srv.request('/api/v1/pair', {
    method: 'POST', headers, body: { code, name, platform },
  });
  if (pair.status !== 200) throw new Error(`pair 失败: ${JSON.stringify(pair.data)}`);
  const token = pair.data.token;
  if (join) {
    const invite = s.groups[0].inviteUrl;
    const r = await srv.request('/api/v1/join', { method: 'POST', token, headers, body: { invite } });
    if (r.status !== 200) throw new Error(`join 失败: ${JSON.stringify(r.data)}`);
  }
  return { token, member: pair.data.member, groupId: s.groups[0].id, name };
}

/**
 * 真实 SSE 客户端：解析 id/data 帧，支持等待指定帧与断线重连头。
 * 非 200 时直接返回 { status, body }，方便断言鉴权失败。
 */
export async function openSse(srv, { path = '/api/events', headers = {} } = {}) {
  const u = new URL(path, srv.base);
  const frames = [];
  const waiters = [];
  let buf = '';
  const req = http.request({
    hostname: u.hostname, port: Number(u.port), path: `${u.pathname}${u.search}`,
    method: 'GET', headers: { Accept: 'text/event-stream', ...headers },
  });
  const opened = new Promise((resolve, reject) => {
    req.on('response', (res) => {
      if (res.statusCode !== 200) {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
        return;
      }
      resolve({ status: res.statusCode, headers: res.headers, body: null });
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf('\n\n')) !== -1) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const f = { id: null, data: null, event: null, json: null };
          for (const line of block.split('\n')) {
            if (line.startsWith('id:')) f.id = Number(line.slice(3).trim()) || null;
            else if (line.startsWith('data:')) f.data = line.slice(5).trim();
            else if (line.startsWith('event:')) f.event = line.slice(6).trim();
          }
          if (!f.data) continue;
          try { f.json = JSON.parse(f.data); } catch { /* 注释帧或非 JSON */ }
          frames.push(f);
          for (const w of [...waiters]) {
            if (w.pred(f)) {
              clearTimeout(w.timer);
              w.done(f);
              waiters.splice(waiters.indexOf(w), 1);
            }
          }
        }
      });
    });
    req.on('error', reject);
  });
  req.end();
  const conn = await opened;
  return {
    ...conn, frames, req,
    waitFor(pred, { timeoutMs = 5000 } = {}) {
      const hit = frames.find(pred);
      if (hit) return Promise.resolve(hit);
      return new Promise((resolve, reject) => {
        const w = {
          pred,
          done: resolve,
          timer: setTimeout(() => reject(new Error('等待 SSE 帧超时')), timeoutMs),
        };
        waiters.push(w);
      });
    },
    close() { try { req.destroy(); } catch { /* 已关闭 */ } },
  };
}

export async function waitFor(fn, { timeoutMs = 15000, intervalMs = 150, label = '条件' } = {}) {
  const end = Date.now() + timeoutMs;
  let last;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`等待超时：${label}${last ? ` (最后值 ${JSON.stringify(last)})` : ''}`);
}

export { freePort, sleep };

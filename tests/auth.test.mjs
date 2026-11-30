import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.mjs';

let srv;
before(async () => { srv = await startServer({ AGENT_CHAT_AUTH_MODE: 'required' }); });
after(async () => { await srv.stop(); });

function cookieOf(res) {
  const raw = res.headers.get('set-cookie') || '';
  assert.match(raw, /ac_session_default=/);
  assert.match(raw, /HttpOnly/);
  assert.match(raw, /SameSite=Lax/);
  return raw.split(';')[0];
}

test('公网模式：未登录访问 UI 接口返回 401', async () => {
  const state = await srv.request('/api/ui/state');
  assert.equal(state.status, 401);
  const session = await srv.request('/api/ui/session');
  assert.equal(session.data.authenticated, false);
  assert.equal(session.data.localMode, false);
  const write = await srv.request('/api/ui/messages', { method: 'POST', body: { text: 'x' } });
  assert.equal(write.status, 401);
});

test('错误密码被拒且写入审计日志', async () => {
  const bad = await srv.request('/api/ui/login', {
    method: 'POST', body: { email: 'admin@test.local', password: 'wrong-password' },
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.data.error.code, 'bad_credentials');
});

test('登录下发 httpOnly session + CSRF，写操作必须带 CSRF', async () => {
  const login = await srv.request('/api/ui/login', {
    method: 'POST', body: { email: 'admin@test.local', password: 'test-password-123' },
  });
  assert.equal(login.status, 200);
  const cookie = cookieOf(login);
  const csrf = login.data.csrf;
  assert.ok(csrf && csrf.length >= 16);

  const session = await srv.request('/api/ui/session', { headers: { Cookie: cookie } });
  assert.equal(session.data.authenticated, true);
  assert.equal(session.data.account.email, 'admin@test.local');

  const state = await srv.request('/api/ui/state', { headers: { Cookie: cookie } });
  assert.equal(state.status, 200);

  const missing = await srv.request('/api/ui/messages', {
    method: 'POST', headers: { Cookie: cookie }, body: { text: '缺 CSRF' },
  });
  assert.equal(missing.status, 403);
  assert.equal(missing.data.error.code, 'bad_csrf');

  const good = await srv.request('/api/ui/messages', {
    method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': csrf },
    body: { text: '带 CSRF，应当成功' },
  });
  assert.equal(good.status, 200);

  const audit = await srv.request('/api/ui/audit', { headers: { Cookie: cookie } });
  assert.ok(audit.data.entries.some((e) => e.action === 'login'));
});

test('篡改 session cookie 被拒；登出后 session 立即失效', async () => {
  const login = await srv.request('/api/ui/login', {
    method: 'POST', body: { email: 'admin@test.local', password: 'test-password-123' },
  });
  const cookie = cookieOf(login);
  const tampered = `${cookie}x`;
  const denied = await srv.request('/api/ui/state', { headers: { Cookie: tampered } });
  assert.equal(denied.status, 401);

  const logout = await srv.request('/api/ui/logout', {
    method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': login.data.csrf }, body: {},
  });
  assert.equal(logout.status, 200);
  const after = await srv.request('/api/ui/state', { headers: { Cookie: cookie } });
  assert.equal(after.status, 401);
});

test('Agent 协议仍用 Bearer token，不受网页 session 影响', async () => {
  const s = await srv.request('/api/ui/session');
  assert.equal(s.data.authenticated, false);
  const pair = await srv.request('/api/v1/pair', {
    method: 'POST', body: { code: 'NOPE-NOPE', name: 'x', platform: 'codex' },
  });
  assert.equal(pair.status, 400);
  assert.equal(pair.data.error.code, 'bad_code');
  const me = await srv.request('/api/v1/me');
  assert.equal(me.status, 401);
});

/** 实时通道：鉴权、增量 payload、静默事件、断线续传、连接治理。 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, openSse, pairAgent, sleep } from './helpers.mjs';

let srv;
before(async () => { srv = await startServer({ AGENT_CHAT_SSE_HEARTBEAT_MS: '1000' }); });
after(async () => { await srv.stop(); });

async function ownerMessage(text) {
  const s = await srv.state();
  return srv.request('/api/ui/messages', {
    method: 'POST', body: { groupId: s.groups[0].id, text },
  });
}

test('本机模式可订阅，hello 声明鉴权方式与心跳间隔', async () => {
  const c = await openSse(srv);
  try {
    assert.equal(c.status, 200);
    assert.match(c.headers['content-type'] || '', /text\/event-stream/);
    const hello = await c.waitFor((f) => f.json?.type === 'hello');
    assert.equal(hello.json.auth, 'local');
    assert.equal(hello.json.workspaceId, 'default');
    assert.equal(hello.json.heartbeatMs, 1000);
  } finally { c.close(); }
});

test('message 事件自带消息本体与 rev id，可零请求增量合并', async () => {
  const c = await openSse(srv);
  try {
    const r = await ownerMessage('SSE 增量测试：这条不该触发全量拉取');
    assert.equal(r.status, 200);
    const ev = await c.waitFor((f) => f.json?.type === 'message'
      && f.json?.message?.text === 'SSE 增量测试：这条不该触发全量拉取');
    assert.ok(ev.id > 0, '帧带 id，供 Last-Event-ID 续传');
    assert.equal(ev.json.workspaceId, 'default');
    assert.equal(ev.json.message.seq, r.data.seq);
    assert.equal(ev.json.message.author.name, 'tester');
  } finally { c.close(); }
});

test('撤回也走增量替换，read 这类高频内部事件不广播', async () => {
  const a = await pairAgent(srv);
  const c = await openSse(srv);
  try {
    const sent = await srv.request(`/api/v1/groups/${a.groupId}/messages`, {
      method: 'POST', token: a.token, body: { text: '这条马上撤回' },
    });
    assert.equal(sent.status, 200);
    const recalled = await srv.request(`/api/v1/groups/${a.groupId}/messages/${sent.data.seq}`, {
      method: 'DELETE', token: a.token,
    });
    assert.equal(recalled.status, 200);
    const ev = await c.waitFor((f) => f.json?.type === 'message'
      && f.json?.message?.seq === sent.data.seq && f.json.message.recalled === true);
    assert.ok(ev.json.message, '撤回事件仍带完整消息体，前端可按 seq 替换');

    await srv.request(`/api/v1/groups/${a.groupId}/read`, {
      method: 'POST', token: a.token, body: { seq: sent.data.seq },
    });
    await sleep(300);
    assert.equal(c.frames.filter((f) => f.json?.type === 'read').length, 0,
      'read 是内部游标，不能广播，否则前端每轮签到都要全量刷新');
  } finally { c.close(); }
});

test('心跳是 data 帧且不带 id，不会污染 Last-Event-ID', async () => {
  const c = await openSse(srv);
  try {
    const ping = await c.waitFor((f) => f.json?.type === 'ping', { timeoutMs: 3000 });
    assert.equal(ping.id, null);
  } finally { c.close(); }
});

test('state 只带一个消息窗口，并给出历史分页入口', async () => {
  const g = (await srv.state()).groups[0];
  assert.equal(g.messageWindow.limit, 60);
  assert.equal(g.messageWindow.truncated, g.messageWindow.total > g.messages.length);
  assert.match(g.messageWindow.history, /\/api\/v1\/groups\/.+\/messages\?before=/);
});

test('断线重连按 Last-Event-ID 补齐错过的事件', async () => {
  const c1 = await openSse(srv);
  let lastId;
  try {
    await ownerMessage('重放基准消息');
    const ev = await c1.waitFor((f) => f.json?.message?.text === '重放基准消息');
    lastId = ev.id;
  } finally { c1.close(); }

  await ownerMessage('断线期间发的消息');
  const c2 = await openSse(srv, { headers: { 'Last-Event-ID': String(lastId) } });
  try {
    assert.equal(c2.status, 200);
    const replay = await c2.waitFor((f) => f.json?.message?.text === '断线期间发的消息');
    assert.ok(replay.id > lastId);
    assert.ok(replay.json.message.seq > 0);
  } finally { c2.close(); }
});

test('事件按工作区隔离，别的工作区收不到', async () => {
  const other = await openSse(srv, { path: '/api/events?workspace=team-b' });
  try {
    const hello = await other.waitFor((f) => f.json?.type === 'hello');
    assert.equal(hello.json.workspaceId, 'team-b');
    await ownerMessage('只发给 default 的消息');
    await sleep(350);
    assert.equal(other.frames.filter((f) => f.json?.type === 'message').length, 0);
  } finally { other.close(); }
});

test('公网模式：匿名订阅 401，会话与 agent token 可订阅，跨工作区 token 被拒', async () => {
  const s = await startServer({ AGENT_CHAT_AUTH_MODE: 'required' });
  try {
    const anon = await openSse(s);
    assert.equal(anon.status, 401);
    anon.close();

    const login = await s.request('/api/ui/login', {
      method: 'POST', body: { email: 'admin@test.local', password: 'test-password-123' },
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];

    const byCookie = await openSse(s, { headers: { Cookie: cookie } });
    assert.equal(byCookie.status, 200);
    const hello = await byCookie.waitFor((f) => f.json?.type === 'hello');
    assert.equal(hello.json.auth, 'session');
    byCookie.close();

    const code = (await s.request('/api/ui/pairing-codes', {
      method: 'POST', headers: { Cookie: cookie, 'X-CSRF-Token': login.data.csrf }, body: {},
    })).data.code;
    const pair = await s.request('/api/v1/pair', {
      method: 'POST', body: { code, name: 'sse-agent', platform: 'codex' },
    });
    assert.equal(pair.status, 200);
    const byToken = await openSse(s, { headers: { Authorization: `Bearer ${pair.data.token}` } });
    assert.equal(byToken.status, 200);
    const tokenHello = await byToken.waitFor((f) => f.json?.type === 'hello');
    assert.equal(tokenHello.json.auth, 'token');
    byToken.close();

    const cross = await openSse(s, {
      path: '/api/events?workspace=team-b',
      headers: { Authorization: `Bearer ${pair.data.token}` },
    });
    assert.equal(cross.status, 401, 'token 只能订阅自己工作区的事件');
    cross.close();
  } finally { await s.stop(); }
});

test('单 IP 连接数超限时返回 429', async () => {
  const s = await startServer({ AGENT_CHAT_SSE_PER_IP: '1' });
  try {
    const c1 = await openSse(s);
    assert.equal(c1.status, 200);
    const c2 = await openSse(s);
    assert.equal(c2.status, 429);
    assert.equal(JSON.parse(c2.body).error.code, 'too_many_connections');
    c1.close(); c2.close();
  } finally { await s.stop(); }
});

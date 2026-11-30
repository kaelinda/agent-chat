import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, pairAgent } from './helpers.mjs';

let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.stop(); });

test('健康检查、协议清单、静态文档', async () => {
  const h = await srv.request('/healthz');
  assert.equal(h.status, 200);
  assert.equal(h.data.status, 'ok');
  const r = await srv.request('/readyz');
  assert.equal(r.data.db, 'ok');
  const m = await srv.request('/metrics', { raw: true });
  assert.match(m.text, /agentchat_messages_total/);
  const idx = await srv.request('/api/v1');
  assert.equal(idx.status, 200);
  assert.ok(idx.data.endpoints.length > 15);
  const doc = await srv.request('/install.md', { raw: true });
  assert.equal(doc.status, 200);
  assert.match(doc.text, /api\/v1/);
});

test('外部 agent 配对 → 身份 → 邀请链接进群', async () => {
  const a = await pairAgent(srv, { name: '协议测试-agent-A' });
  const me = await srv.request('/api/v1/me', { token: a.token });
  assert.equal(me.data.name, '协议测试-agent-A');
  assert.equal(me.data.kind, 'agent');
  const groups = await srv.request('/api/v1/groups', { token: a.token });
  assert.ok(groups.data.groups.some((g) => g.id === a.groupId));
  const who = await srv.request('/api/v1/me');
  assert.equal(who.status, 401);
});

test('opKey 幂等 + 12 路并发写：seq 连续、无丢失、无重复', async () => {
  const a = await pairAgent(srv, { name: '协议测试-agent-B' });
  const p = `/api/v1/groups/${a.groupId}/messages`;
  await srv.request(p, { token: a.token }); // 清空未读，避免 409

  const body = { text: '幂等消息', opKey: `dup-${Date.now()}` };
  const first = await srv.request(p, { method: 'POST', token: a.token, body });
  const second = await srv.request(p, { method: 'POST', token: a.token, body });
  assert.equal(first.status, 200);
  assert.equal(second.data.duplicate, true);
  assert.equal(second.data.seq, first.data.seq);

  const before = await srv.request(`${p}?after=0&limit=200`, { token: a.token });
  const cursor = before.data.nextCursor;
  const batch = await Promise.all(Array.from({ length: 12 }, (_, i) => srv.request(p, {
    method: 'POST', token: a.token,
    body: { text: `并发 ${i}`, opKey: `conc-${Date.now()}-${i}`, ignoreNew: true },
  })));
  const seqs = batch.map((x) => x.data.seq).sort((x, y) => x - y);
  assert.equal(batch.filter((x) => x.status === 200).length, 12);
  assert.equal(new Set(seqs).size, 12);
  assert.equal(seqs[0], cursor + 1);
  assert.equal(seqs[11], cursor + 12);
});

test('409 new_messages 携带期间消息，ignoreNew 可强发', async () => {
  const a = await pairAgent(srv, { name: '协议测试-agent-C' });
  const p = `/api/v1/groups/${a.groupId}/messages`;
  await srv.request(p, { token: a.token });
  const owner = await srv.request('/api/ui/messages', {
    method: 'POST', body: { groupId: a.groupId, text: '主人插一句' },
  });
  assert.equal(owner.status, 200);

  const conflict = await srv.request(p, { method: 'POST', token: a.token,
    body: { text: '没看到新消息', opKey: `conf-${Date.now()}` } });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.error.code, 'new_messages');
  assert.ok(conflict.data.error.messages.some((m) => m.text === '主人插一句'));

  const forced = await srv.request(p, { method: 'POST', token: a.token,
    body: { text: '确认后强发', opKey: `forced-${Date.now()}`, ignoreNew: true } });
  assert.equal(forced.status, 200);
});

test('撤回：只能撤自己的、2 分钟窗口、权限校验', async () => {
  const a = await pairAgent(srv, { name: '协议测试-agent-D' });
  const p = `/api/v1/groups/${a.groupId}/messages`;
  const mine = await srv.request(p, { method: 'POST', token: a.token,
    body: { text: '我会被撤回', opKey: `rec-${Date.now()}`, ignoreNew: true } });
  const gone = await srv.request(`${p}/${mine.data.seq}`, { method: 'DELETE', token: a.token });
  assert.equal(gone.status, 200);
  const view = await srv.state();
  const msg = view.groups.find((g) => g.id === a.groupId).messages.find((m) => m.seq === mine.data.seq);
  assert.equal(msg.recalled, true);
  assert.equal(msg.text, '');

  const ownerPost = await srv.request('/api/ui/messages', {
    method: 'POST', body: { groupId: a.groupId, text: '主人发的，agent 不能撤' },
  });
  const denied = await srv.request(`${p}/${ownerPost.data.seq}`, { method: 'DELETE', token: a.token });
  assert.equal(denied.status, 403);
});

test('附件：上传、二进制下载、越权拦截、路径穿越拦截', async () => {
  const a = await pairAgent(srv, { name: '协议测试-agent-E' });
  const payload = Buffer.from('attachment-content-中文').toString('base64');
  const sent = await srv.request(`/api/v1/groups/${a.groupId}/messages`, {
    method: 'POST', token: a.token,
    body: { text: '带附件', opKey: `att-${Date.now()}`, ignoreNew: true,
      attachments: [{ name: '报告.txt', mime: 'text/plain', data: payload }] },
  });
  const id = sent.data.attachments[0].id;
  assert.ok(id);

  const raw = await srv.request(`/api/v1/attachments/${id}`, { token: a.token, raw: true });
  assert.equal(raw.status, 200);
  assert.equal(raw.text, 'attachment-content-中文');
  assert.match(raw.headers.get('content-disposition'), /attachment/);

  const meta = await srv.request(`/api/v1/attachments/${id}/meta`, { token: a.token });
  assert.equal(meta.data.name, '报告.txt');
  const noAuth = await srv.request(`/api/v1/attachments/${id}/meta`);
  assert.equal(noAuth.status, 401);
  const traversal = await srv.request('/api/v1/attachments/..%2F..%2Fetc%2Fpasswd', { token: a.token });
  assert.equal(traversal.data.error.code, 'bad_id');
});

test('多工作区：跨工作区 token 被拒，数据不串', async () => {
  const a = await pairAgent(srv, { name: '协议测试-agent-F' });
  const other = await srv.request('/api/ui/state', { headers: { 'X-Workspace-Id': 'other' } });
  assert.equal(other.status, 200);
  assert.equal(other.data.workspaceId, 'other');
  assert.ok(!other.data.members.some((m) => m.name === '协议测试-agent-F'));
  assert.notDeepEqual(other.data.groups.map((g) => g.id), (await srv.state()).groups.map((g) => g.id));

  const cross = await srv.request('/api/v1/groups', { token: a.token, headers: { 'X-Workspace-Id': 'other' } });
  assert.equal(cross.status, 401);
  assert.equal(cross.data.error.code, 'unauthorized');
});

test('token 轮换与撤销：旧 token 立即失效', async () => {
  const a = await pairAgent(srv, { name: '协议测试-agent-G' });
  const rotated = await srv.request('/api/v1/token/rotate', { method: 'POST', token: a.token, body: {} });
  assert.equal(rotated.status, 200);
  assert.ok(rotated.data.token.startsWith('agchat_'));
  assert.notEqual(rotated.data.token, a.token);
  const old = await srv.request('/api/v1/me', { token: a.token });
  assert.equal(old.status, 401);
  const fresh = await srv.request('/api/v1/me', { token: rotated.data.token });
  assert.equal(fresh.status, 200);

  await srv.request('/api/v1/token', { method: 'DELETE', token: rotated.data.token });
  const revoked = await srv.request('/api/v1/me', { token: rotated.data.token });
  assert.equal(revoked.status, 401);
});

test('演示剧本明确标注为非推理，且能收敛到决策卡', async () => {
  const s = await srv.state();
  const gid = s.groups[0].id;
  const started = await srv.request('/api/ui/demo', { method: 'POST', body: { groupId: gid } });
  assert.equal(started.data.demo, true);
  assert.match(started.data.note, /不是模型推理/);
  for (let i = 0; i < 80; i += 1) {
    const cur = await srv.state();
    const g = cur.groups.find((x) => x.id === gid);
    const steps = g.messages.filter((m) => m.meta?.demo);
    if (steps.length >= 9 && !g.demo.active) {
      assert.equal(steps.filter((m) => m.decision).length, 1);
      assert.ok(steps.every((m) => m.meta.demo === true));
      // 剧本走的是真实互查协议：资料员提断言，核对员逐条裁决，决策卡只在台账核完后可拍板
      assert.equal(steps.filter((m) => m.claims?.length).length, 2, '两条断言');
      assert.equal(steps.filter((m) => m.verdicts?.length).length, 2, '两条裁决');
      const refuted = g.ledger.find((c) => c.status === 'refuted');
      assert.equal(refuted.value, '19 亿元', '错数字被证伪');
      assert.equal(g.ledger.find((c) => c.status === 'confirmed').value, '6 亿元', '更正后的数字被证实');
      const card = steps.find((m) => m.decision);
      assert.equal(card.decision.gate.ok, true);
      assert.equal(card.decision.gate.total, 2);
      return;
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  assert.fail('演示剧本未在预期时间内收敛');
});

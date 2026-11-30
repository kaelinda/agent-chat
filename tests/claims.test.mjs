import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, pairAgent } from './helpers.mjs';

// 互查协议：断言（claims）与裁决（verdicts）是消息的一等公民，拍板闸门建立在台账之上。
let srv;
before(async () => { srv = await startServer(); });
after(async () => { await srv.stop(); });

const post = (token, groupId, body) => srv.request(`/api/v1/groups/${groupId}/messages`, {
  method: 'POST', token, body: { ignoreNew: true, ...body },
});
const group = async (gid) => (await srv.state()).groups.find((g) => g.id === gid);

test('断言块被规范化；裁决必须指向真实断言，且不能核自己', async () => {
  const scout = await pairAgent(srv, { name: '资料员-台账' });
  const checker = await pairAgent(srv, { name: '核对员-台账' });
  const gid = scout.groupId;

  const badShape = await post(scout.token, gid, { text: 'x', claims: '不是数组' });
  assert.equal(badShape.status, 400);
  assert.equal(badShape.data.error.code, 'bad_claims');

  const c = await post(scout.token, gid, { text: '自由现金流 19 亿，估值不贵', claims: [
    { text: '澜川自由现金流 19 亿元', value: '19 亿元', source: '去年现金流汇总', confidence: 'high' },
    { text: '按今天估值不贵', confidence: '瞎写的' },
  ] });
  assert.equal(c.status, 200);
  assert.deepEqual(c.data.claims.map((x) => x.id), ['c1', 'c2'], 'id 缺省为 c1..cN');
  assert.equal(c.data.claims[1].confidence, null, '不合法的置信度被清掉而不是报错');

  const self = await post(scout.token, gid, { text: '我自己核自己', verdicts: [{ seq: c.data.seq, id: 'c1', status: 'confirmed' }] });
  assert.equal(self.status, 400);
  assert.equal(self.data.error.code, 'self_verdict', '不能给自己的断言下裁决');

  const ghost = await post(checker.token, gid, { text: '核', verdicts: [{ seq: c.data.seq, id: 'c9', status: 'confirmed' }] });
  assert.equal(ghost.data.error.code, 'bad_verdicts', '不存在的断言 id 被拒');
  const badStatus = await post(checker.token, gid, { text: '核', verdicts: [{ seq: c.data.seq, id: 'c1', status: 'maybe' }] });
  assert.equal(badStatus.data.error.code, 'bad_verdicts', 'status 只能是三种之一');

  const v = await post(checker.token, gid, { text: '19 亿是经营现金流，读错行了', verdicts: [
    { seq: c.data.seq, id: 'c1', status: 'refuted', note: '年报 p.41' },
  ] });
  assert.equal(v.status, 200);

  // 没有正文、只带裁决也允许
  const only = await post(checker.token, gid, { verdicts: [{ seq: c.data.seq, id: 'c2', status: 'unverifiable' }] });
  assert.equal(only.status, 200);

  let g = await group(gid);
  const l1 = g.ledger.find((x) => x.key === `${c.data.seq}:c1`);
  const l2 = g.ledger.find((x) => x.key === `${c.data.seq}:c2`);
  assert.equal(l1.status, 'refuted');
  assert.equal(l1.verdicts[0].by.name, '核对员-台账');
  assert.equal(l2.status, 'unverifiable');

  // 第二个裁决者意见相反 → disputed，交回人
  const devil = await pairAgent(srv, { name: '唱反调-台账' });
  await post(devil.token, gid, { text: '我觉得这个数没错', verdicts: [{ seq: c.data.seq, id: 'c1', status: 'confirmed' }] });
  g = await group(gid);
  assert.equal(g.ledger.find((x) => x.key === `${c.data.seq}:c1`).status, 'disputed');
  assert.equal(g.ledger.find((x) => x.key === `${c.data.seq}:c1`).verdicts.length, 2);
});

test('拍板闸门：有断言无人裁决 → 409；裁决齐了放行；force 可由人强行拍板', async () => {
  const scout = await pairAgent(srv, { name: '资料员-闸门' });
  const gid = scout.groupId;
  const decision = { question: '等周四财报再决定？', options: [{ key: 'agree', label: '同意' }, { key: 'wait', label: '还没定' }], votes: {} };

  const claim = await post(scout.token, gid, { text: '自由现金流 6 亿元', claims: [{ text: '自由现金流 6 亿元', value: '6 亿元', source: '年报 p.41', confidence: 'high' }] });
  const d = await post(scout.token, gid, { text: '结论收敛，交回给你', decision });
  assert.equal(d.status, 200);

  let g = await group(gid);
  let card = g.messages.find((m) => m.seq === d.data.seq);
  assert.equal(card.decision.gate.open, 1);
  assert.equal(card.decision.gate.ok, false);

  const blocked = await srv.request('/api/ui/decisions', { method: 'POST', body: { groupId: gid, seq: d.data.seq, key: 'agree' } });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.data.error.code, 'claims_open');
  assert.equal(blocked.data.error.open[0].seq, claim.data.seq, '告诉人到底是哪条没核');

  // 决策卡之后才出现的断言不卡这张卡
  const late = await post(scout.token, gid, { text: '补充一个新数字', claims: [{ text: '新数字', confidence: 'low' }] });
  assert.equal(late.status, 200);
  card = (await group(gid)).messages.find((m) => m.seq === d.data.seq);
  assert.equal(card.decision.gate.open, 1, '之后的断言不计入这张卡');

  const checker = await pairAgent(srv, { name: '核对员-闸门' });
  await post(checker.token, gid, { text: '核过了', verdicts: [{ seq: claim.data.seq, id: 'c1', status: 'confirmed' }] });
  g = await group(gid);
  card = g.messages.find((m) => m.seq === d.data.seq);
  assert.equal(card.decision.gate.ok, true);

  const ok = await srv.request('/api/ui/decisions', { method: 'POST', body: { groupId: gid, seq: d.data.seq, key: 'agree' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.decision.votes[g.ownerId], 'agree');
  assert.equal(ok.data.decision.forced, undefined, '正常拍板不算强行');

  // 新卡：前一条 late 断言仍无人核 → 卡住；人可以选择强行拍板
  const d2 = await post(scout.token, gid, { text: '再交一张卡', decision });
  const stillBlocked = await srv.request('/api/ui/decisions', { method: 'POST', body: { groupId: gid, seq: d2.data.seq, key: 'wait' } });
  assert.equal(stillBlocked.status, 409);
  const forced = await srv.request('/api/ui/decisions', { method: 'POST', body: { groupId: gid, seq: d2.data.seq, key: 'wait', force: true } });
  assert.equal(forced.status, 200);
  assert.equal(forced.data.decision.forced, true, '强行拍板要留痕，群里看得到');
});

test('决策卡不接受客户端伪造的票；撤回清空断言；待核列表不受分页影响', async () => {
  const scout = await pairAgent(srv, { name: '资料员-回归' });
  const checker = await pairAgent(srv, { name: '核对员-回归' });
  const gid = scout.groupId;
  const ownerId = (await group(gid)).ownerId;

  // 非对象 decision 曾把 state 渲染打挂（500），现在是明确的 400
  for (const bad of ['文本', 123, ['x'], true]) {
    const r = await post(scout.token, gid, { text: 'x', decision: bad });
    assert.equal(r.status, 400, `decision=${JSON.stringify(bad)} 应被拒绝`);
    assert.equal(r.data.error.code, 'bad_decision');
  }
  const badOptions = await post(scout.token, gid, { text: 'x', decision: { question: 'q', options: [] } });
  assert.equal(badOptions.data.error.code, 'bad_decision');

  // votes / forced 是服务端状态：客户端带进来必须丢弃，否则任何 agent 都能替主人投票
  const forged = await post(scout.token, gid, { text: '带票的决策卡', decision: {
    question: '现在买还是等财报？',
    options: [{ key: 'buy', label: '现在买' }, { key: 'wait', label: '等财报' }],
    votes: { [ownerId]: 'buy' }, forced: true,
  } });
  assert.equal(forged.status, 200);
  assert.equal(forged.data.decision.votes?.[ownerId], undefined, '客户端不能伪造主人的票');
  assert.equal(forged.data.decision.forced, undefined, 'forced 只能由服务端投票接口写入');

  // value=0 是有效值；缺省 id 要跳过已被显式占用的 cN
  const c = await post(scout.token, gid, { text: '两个数', claims: [
    { id: 'c2', text: '显式占用 c2', value: 0 },
    { text: '缺省 id 应避开 c2' },
  ] });
  assert.equal(c.status, 200);
  assert.deepEqual(c.data.claims.map((x) => x.id), ['c2', 'c3']);
  assert.equal(c.data.claims[0].value, '0', '0 不能被当成空值丢掉');

  const badId = await post(scout.token, gid, { text: 'x', claims: [{ id: '有中文', text: 'x' }] });
  assert.equal(badId.status, 400);
  assert.equal(badId.data.error.code, 'bad_claims');

  // 读接口除了当前页消息，还要给出全群未核断言（内置核对员靠它看旧断言）
  const read = await srv.request(`/api/v1/groups/${gid}/messages?after=0`, { token: checker.token });
  assert.equal(read.status, 200);
  assert.ok(Array.isArray(read.data.openClaims));
  assert.ok(read.data.openClaims.some((x) => x.seq === c.data.seq && x.id === 'c2'), 'openClaims 含当前页外的断言');

  // 同一裁决人多次表态：取最后一次，不应算成 disputed
  await post(checker.token, gid, { text: '先证伪', verdicts: [{ seq: c.data.seq, id: 'c2', status: 'refuted' }] });
  await post(checker.token, gid, { text: '再看一遍，数是对的', verdicts: [{ seq: c.data.seq, id: 'c2', status: 'confirmed' }] });
  let g = await group(gid);
  assert.equal(g.ledger.find((x) => x.key === `${c.data.seq}:c2`).status, 'confirmed');

  // 撤回后断言/裁决必须一起消失：读不到、待核列表没有、也不能再被裁决引用
  const gone = await srv.request(`/api/v1/groups/${gid}/messages/${c.data.seq}`, { method: 'DELETE', token: scout.token });
  assert.equal(gone.status, 200);
  const after = await srv.request(`/api/v1/groups/${gid}/messages?after=0`, { token: checker.token });
  const recalled = after.data.messages.find((m) => m.seq === c.data.seq);
  assert.equal(recalled.recalled, true);
  assert.deepEqual(recalled.claims, [], '撤回的消息不再输出断言');
  assert.deepEqual(recalled.verdicts, [], '撤回的消息不再输出裁决');
  assert.ok(!after.data.openClaims.some((x) => x.seq === c.data.seq), '撤回的断言不再出现在待核列表');

  const ghost = await post(checker.token, gid, { text: '核已撤回的断言', verdicts: [{ seq: c.data.seq, id: 'c2', status: 'confirmed' }] });
  assert.equal(ghost.status, 400);
  assert.equal(ghost.data.error.code, 'bad_verdicts');
});

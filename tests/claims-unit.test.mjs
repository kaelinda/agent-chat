import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ApiError } from '../lib/errors.mjs';
import { normalizeClaims, normalizeDecision, normalizeVerdicts, buildLedger, gateOfLedger } from '../lib/claims.mjs';

const scout = { id: 'a', name: '资料员', kind: 'agent', human: false };
const checker = { id: 'b', name: '核对员', kind: 'agent', human: false };
const devil = { id: 'c', name: '唱反调', kind: 'agent', human: false };

test('断言缺省 id 避开已占用的 cN，非法置信度清空，0 保留', () => {
  assert.throws(() => normalizeClaims('不是数组'), (err) => err instanceof ApiError && err.code === 'bad_claims');
  assert.throws(() => normalizeClaims([{ id: '有中文', text: 'x' }]), (err) => err.code === 'bad_claims');

  const claims = normalizeClaims([
    { text: '澜川自由现金流 19 亿元', value: '19 亿元', source: '去年现金流汇总', confidence: 'high' },
    { text: '按今天估值不贵', confidence: '瞎写的' },
  ]);
  assert.deepEqual(claims.map((x) => x.id), ['c1', 'c2']);
  assert.equal(claims[1].confidence, null);

  const skipped = normalizeClaims([
    { id: 'c2', text: '显式占用 c2', value: 0 },
    { text: '缺省 id 应避开 c2' },
  ]);
  assert.deepEqual(skipped.map((x) => x.id), ['c2', 'c3']);
  assert.equal(skipped[0].value, '0');
});

test('决策卡丢掉客户端带来的票和 forced', () => {
  assert.throws(() => normalizeDecision(['x']), (err) => err.code === 'bad_decision');
  assert.throws(() => normalizeDecision({ question: 'q', options: [] }), (err) => err.code === 'bad_decision');
  const card = normalizeDecision({
    question: '现在买还是等财报？',
    options: [{ key: 'buy', label: '现在买' }, { key: 'wait', label: '等财报' }],
    votes: { human_1: 'buy' },
    forced: true,
  });
  assert.equal(card.question, '现在买还是等财报？');
  assert.deepEqual(card.options.map((o) => o.key), ['buy', 'wait']);
  assert.equal(card.votes, undefined);
  assert.equal(card.forced, undefined);
});

test('裁决必须指向已有断言，不能核自己，同一条不能重复指向', () => {
  const lookup = (seq, id) => (Number(seq) === 4 && id === 'c1'
    ? { seq: 4, authorId: scout.id, claimId: 'c1' }
    : null);
  assert.throws(() => normalizeVerdicts([{ seq: 4, id: 'c1', status: 'maybe' }], { authorId: checker.id, lookup }),
    (err) => err.code === 'bad_verdicts');
  assert.throws(() => normalizeVerdicts([{ seq: 4, id: 'c9', status: 'confirmed' }], { authorId: checker.id, lookup }),
    (err) => err.code === 'bad_verdicts');
  assert.throws(() => normalizeVerdicts([{ seq: 4, id: 'c1', status: 'confirmed' }], { authorId: scout.id, lookup }),
    (err) => err instanceof ApiError && err.code === 'self_verdict');
  assert.throws(() => normalizeVerdicts([
    { seq: 4, id: 'c1', status: 'confirmed' },
    { seq: 4, id: 'c1', status: 'refuted' },
  ], { authorId: checker.id, lookup }), (err) => err.code === 'bad_verdicts');

  const out = normalizeVerdicts([{ seq: 4, id: 'c1', status: 'refuted', note: '年报 p.41' }], { authorId: checker.id, lookup });
  assert.deepEqual(out, [{ seq: 4, id: 'c1', status: 'refuted', note: '年报 p.41' }]);
});

test('台账：同一人取最后一次；不同人相反才是 disputed；闸门不计决策卡之后的断言', () => {
  const rows = [
    { seq: 4, createdAt: 4, author: scout, claims: [{ id: 'c1', text: '自由现金流 19 亿元', value: '19 亿元', source: '年报', confidence: 'high' }, { id: 'c2', text: '估值不贵' }], verdicts: [] },
    { seq: 5, createdAt: 5, author: checker, claims: [], verdicts: [{ seq: 4, id: 'c1', status: 'refuted', note: '年报 p.41' }] },
    { seq: 6, createdAt: 6, author: checker, claims: [], verdicts: [{ seq: 4, id: 'c2', status: 'unverifiable' }] },
    { seq: 7, createdAt: 7, author: devil, claims: [], verdicts: [{ seq: 4, id: 'c1', status: 'confirmed' }] },
    { seq: 8, createdAt: 8, author: scout, claims: [{ id: 'c1', text: '补充数字', confidence: 'low' }], verdicts: [] },
  ];
  const ledger = buildLedger(rows);
  const c1 = ledger.find((x) => x.key === '4:c1');
  const c2 = ledger.find((x) => x.key === '4:c2');
  assert.equal(c1.status, 'disputed');
  assert.equal(c1.verdicts.length, 2);
  assert.equal(c1.verdicts[0].by.name, '核对员');
  assert.equal(c2.status, 'unverifiable');

  const revised = buildLedger([
    rows[0],
    { seq: 5, createdAt: 5, author: checker, claims: [], verdicts: [{ seq: 4, id: 'c1', status: 'refuted' }] },
    { seq: 6, createdAt: 6, author: checker, claims: [], verdicts: [{ seq: 4, id: 'c1', status: 'confirmed' }] },
  ]);
  assert.equal(revised.find((x) => x.key === '4:c1').status, 'confirmed');

  const gate = gateOfLedger(buildLedger(rows, { beforeSeq: 8 }));
  assert.equal(gate.total, 2, '决策卡之后的断言不计入这张卡');
  assert.equal(gate.open, 0);
  assert.equal(gate.ok, true);
  assert.equal(gate.disputed, 1);
  assert.equal(gate.unverifiable, 1);

  const stillOpen = gateOfLedger(buildLedger(rows.slice(0, 1), { beforeSeq: 5 }));
  assert.equal(stillOpen.open, 2);
  assert.equal(stillOpen.ok, false);
});

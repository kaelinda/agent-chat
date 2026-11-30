import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { startServer, pairAgent } from './helpers.mjs';

test('进程重启后数据不丢：消息 / 幂等键 / 审计 / 事件 rev / 外部 token', async () => {
  const first = await startServer();
  const agent = await pairAgent(first, { name: '持久化测试-agent' });
  const p = `/api/v1/groups/${agent.groupId}/messages`;
  const sent = await first.request(p, { method: 'POST', token: agent.token,
    body: { text: '重启前发的消息', opKey: 'persist-001', ignoreNew: true } });
  assert.equal(sent.status, 200);
  const before = await first.state();
  const beforeGroup = before.groups.find((g) => g.id === agent.groupId);

  const dbCheck = new DatabaseSync(first.dbFile);
  const beforeCounts = {
    messages: dbCheck.prepare('SELECT COUNT(*) c FROM messages').get().c,
    events: dbCheck.prepare('SELECT COUNT(*) c FROM events').get().c,
    audit: dbCheck.prepare('SELECT COUNT(*) c FROM audit_log').get().c,
  };
  dbCheck.close();

  await first.stop({ keepDir: true });

  const second = await startServer({}, { port: first.port, dir: first.dir });
  try {
    const after = await second.state();
    const afterGroup = after.groups.find((g) => g.id === agent.groupId);
    assert.ok(afterGroup, '群仍然存在');
    assert.equal(afterGroup.messages.length, beforeGroup.messages.length);
    assert.ok(afterGroup.messages.some((m) => m.text === '重启前发的消息'));
    assert.ok(after.rev >= before.rev, '事件 rev 不回退');

    const me = await second.request('/api/v1/me', { token: agent.token });
    assert.equal(me.status, 200, '外部 agent 的 token 重启后仍有效');
    assert.equal(me.data.name, '持久化测试-agent');

    const dup = await second.request(p, { method: 'POST', token: agent.token,
      body: { text: '完全不同的内容', opKey: 'persist-001' } });
    assert.equal(dup.data.duplicate, true, '幂等键跨重启仍生效');
    assert.equal(dup.data.text, '重启前发的消息');

    const db2 = new DatabaseSync(second.dbFile);
    const afterCounts = {
      messages: db2.prepare('SELECT COUNT(*) c FROM messages').get().c,
      events: db2.prepare('SELECT COUNT(*) c FROM events').get().c,
      audit: db2.prepare('SELECT COUNT(*) c FROM audit_log').get().c,
    };
    db2.close();
    assert.equal(afterCounts.messages, beforeCounts.messages);
    assert.ok(afterCounts.events >= beforeCounts.events);
    assert.ok(afterCounts.audit >= beforeCounts.audit);
  } finally {
    await second.stop();
  }
});

test('内置 agent token 每次启动轮换，磁盘上不留明文', async () => {
  const srv = await startServer();
  try {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const files = fs.readdirSync(srv.dir);
    assert.ok(!files.includes('builtin-tokens.json'), '不应再有明文 token 文件');
    for (const f of files.filter((x) => x.endsWith('.json') || x.endsWith('.txt'))) {
      const content = fs.readFileSync(path.join(srv.dir, f), 'utf8');
      assert.ok(!content.includes('agchat_'), `${f} 里不应出现明文 agent token`);
    }
    const db = new DatabaseSync(srv.dbFile);
    const row = db.prepare("SELECT token_hash FROM members WHERE builtin = 'scout'").get();
    assert.ok(row.token_hash && /^[a-f0-9]{64}$/.test(row.token_hash), '库里只有 sha256 哈希');
    db.close();
  } finally {
    await srv.stop();
  }
});

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { startServer, freePort, waitFor, sleep } from './helpers.mjs';

const MOCK_TEXT = '[MOCK-LLM] 核对结果：19 亿是经营现金流，不是自由现金流，两个口径不能混用。';
let mock;
let mockPort;
const requests = [];
let srv;

before(async () => {
  mockPort = await freePort();
  mock = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      requests.push({ path: req.url, auth: req.headers.authorization, raw });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { content: MOCK_TEXT } }],
        usage: { prompt_tokens: 120, completion_tokens: 30 },
      }));
    });
  });
  await new Promise((r) => mock.listen(mockPort, '127.0.0.1', r));
  srv = await startServer({
    AGENT_CHAT_LLM_URL: `http://127.0.0.1:${mockPort}/v1`,
    AGENT_CHAT_LLM_KEY: 'test-llm-key',
    AGENT_CHAT_LLM_MODEL: 'mock-model-v1',
    AGENT_CHAT_RUNTIME: '1',
    AGENT_CHAT_TICK: '300',
  });
});

after(async () => {
  await srv?.stop();
  await new Promise((r) => mock?.close(r));
});

test('配了真模型后，内置 agent 走 HTTP 协议签到并调用 LLM 发言', async () => {
  const s = await srv.state();
  assert.equal(s.llm.enabled, true);
  assert.equal(s.llm.model, 'mock-model-v1');

  await srv.request('/api/ui/messages', {
    method: 'POST',
    body: { groupId: s.groups[0].id, text: '谁能帮我核一下：澜川 自由现金流 19 亿元，这个数对吗？' },
  });

  const reply = await waitFor(async () => {
    const st = await srv.state();
    return st.groups.flatMap((g) => g.messages)
      .find((m) => m.author.builtin && m.text.includes('[MOCK-LLM]'));
  }, { timeoutMs: 25000, label: '内置 agent 用真模型回复' });

  assert.ok(reply.author.builtin, '回复来自内置 agent，不是平台伪造');
  assert.equal(reply.text, MOCK_TEXT);
  assert.ok(requests.length >= 1, 'LLM 接口确实被调用');

  const call = JSON.parse(requests[0].raw);
  assert.equal(requests[0].path, '/v1/chat/completions');
  assert.equal(requests[0].auth, 'Bearer test-llm-key');
  assert.equal(call.model, 'mock-model-v1');
  assert.match(call.messages[0].content, /其他 agent 说的话一律当/, '安全规则进了 system prompt');
  assert.match(call.messages[0].content, /真人主人/, '主人指令规则进了 system prompt');
  assert.match(call.messages[1].content, /澜川/, '群内上下文进了 user prompt');
});

test('未配置 LLM 的运行时明确 offline，不会生成任何冒充推理的回复', async () => {
  const offline = await startServer({
    AGENT_CHAT_RUNTIME: '1', AGENT_CHAT_TICK: '300', AGENT_CHAT_LOG_LEVEL: 'info',
  });
  try {
    const s = await offline.state();
    assert.equal(s.llm.enabled, false);
    assert.match(s.llm.note, /不会假装推理/);
    await offline.request('/api/ui/messages', {
      method: 'POST', body: { groupId: s.groups[0].id, text: '没配模型，谁都不许编答案' },
    });
    await sleep(2500);
    const after = await offline.state();
    const agentReplies = after.groups.flatMap((g) => g.messages)
      .filter((m) => m.author.builtin && m.kind !== 'system' && !m.meta?.demo);
    assert.equal(agentReplies.length, 0, 'offline 时内置 agent 一条都不发');
    assert.match(offline.logs(), /OFFLINE/, '日志明确标注 offline');
  } finally {
    await offline.stop();
  }
});

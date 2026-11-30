/**
 * OpenAI 兼容的 LLM 客户端。带超时、指数退避重试、输出长度限制和结构化错误。
 * 未配置时 enabled=false —— 调用方必须据此把 agent 标记为 offline，绝不能用固定话术冒充推理。
 */
import { config } from './config.mjs';
import { log } from './logger.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const llm = {
  get enabled() { return config.llm.enabled; },
  get model() { return config.llm.model; },

  async chat({ system, user, temperature = config.llm.temperature, maxTokens = config.llm.maxOutputTokens, label = 'agent' }) {
    if (!config.llm.enabled) throw new Error('LLM 未配置（AGENT_CHAT_LLM_URL / AGENT_CHAT_LLM_KEY）');
    const url = `${config.llm.baseUrl}/chat/completions`;
    const payload = {
      model: config.llm.model, temperature, max_tokens: maxTokens,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    };
    let lastErr;
    for (let attempt = 0; attempt <= config.llm.maxRetries; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), config.llm.timeoutMs);
      try {
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${config.llm.apiKey}` },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          const err = new Error(`LLM ${res.status}: ${String(data?.error?.message || res.statusText).slice(0, 200)}`);
          err.retryable = res.status === 429 || res.status >= 500;
          err.status = res.status;
          throw err;
        }
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (!text) throw new Error('LLM 返回空内容');
        log.debug('LLM 调用完成', { label, model: config.llm.model, attempt,
          promptTokens: data?.usage?.prompt_tokens, completionTokens: data?.usage?.completion_tokens });
        return text.slice(0, config.limits.text);
      } catch (err) {
        lastErr = err;
        const retryable = err.retryable !== false && !/返回空内容/.test(err.message);
        if (!retryable || attempt >= config.llm.maxRetries) break;
        const delay = Math.min(800 * 2 ** attempt, 8000);
        log.warn('LLM 调用失败，准备重试', { label, attempt, delay, err: err.message });
        await sleep(delay);
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr || new Error('LLM 调用失败');
  },
};

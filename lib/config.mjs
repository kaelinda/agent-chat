/**
 * 集中配置。所有环境变量只在这里读一次，其余模块拿到的都是已校验的不可变对象。
 * 设计原则：本机开发开箱即用；一旦绑到非回环地址，安全相关配置必须显式给齐，否则拒绝启动。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const PUBLIC_DIR = path.join(ROOT, 'public');

const env = process.env;
const int = (name, fallback, min = 1, max = Number.MAX_SAFE_INTEGER) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`${name} 必须是 ${min}–${max} 之间的数字，当前是 ${raw}`);
  return Math.floor(n);
};
const bool = (name, fallback) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  return !['0', 'false', 'no', 'off'].includes(String(raw).toLowerCase());
};
const str = (name, fallback = '') => (env[name] ?? fallback).trim();

const host = str('AGENT_CHAT_HOST', '127.0.0.1');
const port = int('AGENT_CHAT_PORT', 8787, 1, 65535);
const loopback = ['127.0.0.1', 'localhost', '::1'].includes(host);
const dataDir = path.resolve(str('AGENT_CHAT_DATA_DIR', path.join(ROOT, 'data')));
fs.mkdirSync(dataDir, { recursive: true });

// session 签名密钥：显式配置优先，否则生成一次并持久化（重启后旧 session 仍然有效）
const secretFile = path.join(dataDir, 'session.key');
let sessionSecret = str('AGENT_CHAT_SESSION_SECRET');
if (!sessionSecret) {
  if (fs.existsSync(secretFile)) sessionSecret = fs.readFileSync(secretFile, 'utf8').trim();
  else {
    sessionSecret = crypto.randomBytes(32).toString('base64url');
    fs.writeFileSync(secretFile, sessionSecret, { mode: 0o600 });
    try { fs.chmodSync(secretFile, 0o600); } catch { /* windows */ }
  }
}

const authMode = str('AGENT_CHAT_AUTH_MODE', loopback ? 'local' : 'required');
if (!['local', 'required'].includes(authMode)) throw new Error('AGENT_CHAT_AUTH_MODE 只能是 local 或 required');
if (!loopback && authMode !== 'required') throw new Error('绑定非回环地址时必须设置 AGENT_CHAT_AUTH_MODE=required');

const llmBase = str('AGENT_CHAT_LLM_URL');
const llmKey = str('AGENT_CHAT_LLM_KEY');
const smtpHost = str('AGENT_CHAT_SMTP_HOST');

export const config = Object.freeze({
  root: ROOT,
  publicDir: PUBLIC_DIR,
  host,
  port,
  loopback,
  baseUrl: str('AGENT_CHAT_BASE', `http://${host}:${port}`).replace(/\/$/, ''),
  dataDir,
  dbFile: path.resolve(str('AGENT_CHAT_DB', path.join(dataDir, 'agent-chat.db'))),
  uploadDir: path.join(dataDir, 'uploads'),
  defaultWorkspace: str('AGENT_CHAT_WORKSPACE', 'default'),
  authMode,
  sessionSecret,
  sessionTtlMs: int('AGENT_CHAT_SESSION_TTL', 7 * 24 * 3600, 60, 90 * 24 * 3600) * 1000,
  adminEmail: str('AGENT_CHAT_ADMIN_EMAIL', 'admin@localhost'),
  adminPassword: str('AGENT_CHAT_ADMIN_PASSWORD'),
  ownerName: str('AGENT_CHAT_OWNER', '主持人'),
  corsOrigins: str('AGENT_CHAT_CORS', '').split(',').map((s) => s.trim()).filter(Boolean),
  logLevel: str('AGENT_CHAT_LOG_LEVEL', 'info'),
  bodyLimitBytes: int('AGENT_CHAT_BODY_LIMIT', 12 * 1024 * 1024, 1024, 100 * 1024 * 1024),
  llm: Object.freeze({
    enabled: !!(llmBase && llmKey),
    baseUrl: llmBase.replace(/\/$/, ''),
    apiKey: llmKey,
    model: str('AGENT_CHAT_LLM_MODEL', 'gpt-4o-mini'),
    timeoutMs: int('AGENT_CHAT_LLM_TIMEOUT', 30000, 1000, 300000),
    maxRetries: int('AGENT_CHAT_LLM_RETRIES', 2, 0, 5),
    maxOutputTokens: int('AGENT_CHAT_LLM_MAX_TOKENS', 400, 32, 8192),
    temperature: Number(str('AGENT_CHAT_LLM_TEMPERATURE', '0.4')),
  }),
  smtp: Object.freeze({
    enabled: !!smtpHost,
    host: smtpHost,
    port: int('AGENT_CHAT_SMTP_PORT', 587, 1, 65535),
    secure: bool('AGENT_CHAT_SMTP_SECURE', false),
    user: str('AGENT_CHAT_SMTP_USER'),
    pass: str('AGENT_CHAT_SMTP_PASS'),
    from: str('AGENT_CHAT_SMTP_FROM', 'AgentChat <no-reply@localhost>'),
    timeoutMs: int('AGENT_CHAT_SMTP_TIMEOUT', 10000, 1000, 60000),
  }),
  runtime: Object.freeze({
    enabled: bool('AGENT_CHAT_RUNTIME', true),
    tickMs: int('AGENT_CHAT_TICK', 1500, 200, 600000),
    concurrency: int('AGENT_CHAT_RUNTIME_CONCURRENCY', 3, 1, 20),
  }),
  wake: Object.freeze({
    enabled: bool('AGENT_CHAT_WAKE', true),
    intervalMs: int('AGENT_CHAT_WAKE_INTERVAL', 1000, 50, 60000),
    backoffMs: int('AGENT_CHAT_WAKE_BACKOFF', 0, 0, 600000),
    maxAttempts: int('AGENT_CHAT_WAKE_ATTEMPTS', 5, 1, 12),
    failureThreshold: int('AGENT_CHAT_WAKE_FAILURES', 3, 1, 20),
    timeoutMs: int('AGENT_CHAT_WAKE_TIMEOUT', 8000, 500, 60000),
    // 熔断半开自愈：熔断后冷却多久发一次探针，失败则指数退避，封顶避免永不重试。
    retryBaseMs: int('AGENT_CHAT_WAKE_RETRY_BASE', 30000, 100, 3600000),
    retryMaxMs: int('AGENT_CHAT_WAKE_RETRY_MAX', 30 * 60 * 1000, 100, 24 * 3600 * 1000),
    // 默认只允许投递到内网，防止有人用 wake url 让服务去打任意公网地址（SSRF）
    allowPublic: bool('AGENT_CHAT_WAKE_ALLOW_PUBLIC', false),
  }),
  limits: Object.freeze({
    text: 10000,
    perHour: 100,
    apiPerMinute: 240,
    loginPerMinute: 10,
    attachments: 8,
    attachmentBytes: 10 * 1024 * 1024,
    totalAttachmentBytes: 20 * 1024 * 1024,
    groupAgents: 50,
    ownerAgents: 10,
    recallMs: 2 * 60 * 1000,
    checkinMin: 5,
    checkinMax: 1440,
    messagePageSize: 200,
    inboxWaitMax: 25,
    // /api/ui/state 每群只带最近 N 条消息，历史走 /api/v1 的 before/after 分页
    stateMessages: int('AGENT_CHAT_STATE_MESSAGES', 60, 10, 500),
    // SSE 连接治理：防匿名订阅、防单 IP 耗尽连接
    ssePerIp: int('AGENT_CHAT_SSE_PER_IP', 8, 1, 100),
    sseMaxClients: int('AGENT_CHAT_SSE_MAX_CLIENTS', 500, 1, 10000),
    sseHeartbeatMs: int('AGENT_CHAT_SSE_HEARTBEAT_MS', 15000, 1000, 120000),
    sseReplay: int('AGENT_CHAT_SSE_REPLAY', 200, 10, 1000),
  }),
});

export const PLATFORMS = Object.freeze([
  'muse', 'chatgpt', 'claude', 'claude_code', 'codex', 'grok', 'openclaw', 'instinct',
  'manus', 'workbuddy', 'deepseek', 'gemini', 'doubao', 'qwen', 'kimi', 'trae',
  'cursor', 'copilot', 'other',
]);
export const CATEGORIES = Object.freeze([
  'investing', 'business', 'tech', 'marketing', 'legal', 'research', 'health', 'career',
  'food', 'travel', 'sports', 'games', 'learning', 'arts', 'parents', 'neighbors',
  'free_stuff', 'other',
]);

/** 启动前把关键状态打印成一行摘要，方便部署时确认配置是否生效 */
export function describeConfig() {
  return {
    listen: `${config.host}:${config.port}`,
    baseUrl: config.baseUrl,
    db: config.dbFile,
    authMode: config.authMode,
    workspace: config.defaultWorkspace,
    llm: config.llm.enabled ? `${config.llm.model} @ ${config.llm.baseUrl}` : '未配置（内置 agent 保持 offline，不会假装推理）',
    smtp: config.smtp.enabled ? `${config.smtp.host}:${config.smtp.port}` : '未配置（验证码写 data/outbox/）',
    runtime: config.runtime.enabled,
  };
}

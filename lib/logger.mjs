/** 结构化日志：每行一个 JSON，可直接被 journald / docker logs / Loki 采集。 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { config } from './config.mjs';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold = LEVELS[config.logLevel] ?? LEVELS.info;
const als = new AsyncLocalStorage();

export function withRequestContext(req, fn) {
  const ctx = {
    requestId: req.headers['x-request-id'] || randomUUID(),
    method: req.method,
    path: (req.url || '').split('?')[0],
    ip: (req.socket?.remoteAddress || '').replace(/^::ffff:/, ''),
  };
  return als.run(ctx, fn);
}

export function context() {
  return als.getStore() || {};
}

function write(level, msg, fields = {}) {
  if (LEVELS[level] < threshold) return;
  const line = {
    t: new Date().toISOString(),
    level,
    msg,
    ...context(),
    ...fields,
  };
  const out = JSON.stringify(line);
  if (level === 'error' || level === 'warn') process.stderr.write(`${out}\n`);
  else process.stdout.write(`${out}\n`);
}

export const log = {
  debug: (msg, f) => write('debug', msg, f),
  info: (msg, f) => write('info', msg, f),
  warn: (msg, f) => write('warn', msg, f),
  error: (msg, f) => write('error', msg, f),
};

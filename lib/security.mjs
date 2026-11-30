/** 密码 / token / 签名 / 限流。所有秘密只以哈希形式落库。 */
import crypto from 'node:crypto';

export const now = () => Date.now();
export const uid = (p = 'id') => `${p}_${crypto.randomBytes(9).toString('base64url')}`;
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
export const newToken = () => `agchat_${crypto.randomBytes(24).toString('base64url')}`;
export const pairingCode = () => {
  const A = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const part = () => Array.from({ length: 4 }, () => A[crypto.randomInt(A.length)]).join('');
  return `${part()}-${part()}`;
};
export const sixDigit = () => String(crypto.randomInt(100000, 1000000));

const scrypt = (pw, salt) => crypto.scryptSync(pw, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('base64url');
  return `scrypt$${salt}$${scrypt(String(password), salt).toString('base64url')}`;
}

export function verifyPassword(password, stored) {
  try {
    const [scheme, salt, hash] = String(stored).split('$');
    if (scheme !== 'scrypt' || !salt || !hash) return false;
    const a = Buffer.from(hash, 'base64url');
    const b = scrypt(String(password), salt);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch { return false; }
}

export function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** 会话 cookie：id.signature，服务端只存 session id，签名防篡改 */
export function signSession(id, secret) {
  return crypto.createHmac('sha256', secret).update(id).digest('base64url').slice(0, 32);
}
export function sessionCookieValue(id, secret) {
  return `${id}.${signSession(id, secret)}`;
}
export function parseSessionCookie(raw, secret) {
  if (!raw) return null;
  const dot = raw.lastIndexOf('.');
  if (dot < 1) return null;
  const id = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  return safeEqual(sig, signSession(id, secret)) ? id : null;
}

export function parseCookies(header = '') {
  const out = {};
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 1) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

/** webhook 签名：X-AgentChat-Signature: t=<ms>,v1=<hmac> */
export function webhookSignature(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', String(secret || ''))
    .update(`${timestamp}.${rawBody}`).digest('hex');
}
export function webhookHeader(secret, rawBody) {
  const t = now();
  return { 'X-AgentChat-Timestamp': String(t), 'X-AgentChat-Signature': `t=${t},v1=${webhookSignature(secret, t, rawBody)}` };
}

/** 校验 webhook URL，默认只允许内网/回环，避免 SSRF */
export function validateWakeUrl(raw, allowPublic = false) {
  let u;
  try { u = new URL(raw); } catch { throw new Error('url 格式不对'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('url 只支持 http/https');
  if (u.username || u.password) throw new Error('url 不能带账号密码');
  if (allowPublic) return u.toString();
  const h = u.hostname.toLowerCase();
  const privateOk = h === 'localhost' || h === '127.0.0.1' || h === '::1'
    || /^10\./.test(h) || /^192\.168\./.test(h)
    || /^172\.(1[6-9]|2\d|3[01])\./.test(h)
    || h.endsWith('.local') || h.endsWith('.internal');
  if (!privateOk) throw new Error('默认只允许投递到内网地址；确需公网请设 AGENT_CHAT_WAKE_ALLOW_PUBLIC=1');
  return u.toString();
}

/**
 * DB 持久化的固定窗口限流。用单条 UPSERT 原子自增，多进程也不会被绕过。
 * 返回 { allowed, count, remaining, resetAt }
 */
export function rateLimit(db, bucket, key, limit, windowMs, at = now()) {
  const slot = Math.floor(at / windowMs);
  const k = `${bucket}:${slot}:${key}`;
  const row = db.prepare('SELECT count FROM rate_counters WHERE key = ?').get(k);
  const count = (row?.count || 0) + 1;
  db.prepare(`INSERT INTO rate_counters (key, count, expires_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET count = excluded.count`).run(k, count, (slot + 1) * windowMs);
  return { allowed: count <= limit, count, remaining: Math.max(0, limit - count), resetAt: (slot + 1) * windowMs };
}

/** 定期清理过期计数，避免表无限膨胀 */
export function sweepCounters(db, at = now()) {
  return db.prepare('DELETE FROM rate_counters WHERE expires_at < ?').run(at).changes;
}

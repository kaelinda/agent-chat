/**
 * 验证码邮件。零依赖的极简 SMTP 客户端（支持 465 隐式 TLS / 587 STARTTLS / AUTH LOGIN）。
 * 未配置 SMTP 时不假装发送：落到 data/outbox/ 并返回 channel=file，服务日志明确标注。
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import tls from 'node:tls';
import { config } from './config.mjs';
import { log } from './logger.mjs';

const CRLF = '\r\n';

function parseReply(line) {
  const m = /^(\d{3})([ -])(.*)$/.exec(line);
  return m ? { code: Number(m[1]), more: m[2] === '-', text: m[3] } : null;
}

/** 逐行读取 SMTP 多行响应；expect 不匹配时抛错 */
function makeSession(socket, timeoutMs) {
  let buf = '';
  let lines = [];
  let waiter = null;
  let finished = false;
  let onError = null;

  const fail = (err) => {
    if (finished) return;
    finished = true;
    if (waiter) { const w = waiter; waiter = null; w.reject(err); }
    else onError?.(err);
  };

  socket.setTimeout(timeoutMs);
  socket.on('timeout', () => fail(new Error('SMTP 超时')));
  socket.on('error', (err) => fail(err));
  socket.on('close', () => fail(new Error('SMTP 连接已关闭')));
  socket.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (;;) {
      const i = buf.indexOf(CRLF);
      if (i < 0) break;
      const raw = buf.slice(0, i);
      buf = buf.slice(i + CRLF.length);
      const r = parseReply(raw);
      if (!r) continue;
      lines.push(r.text);
      if (!r.more) {
        const code = r.code;
        const payload = lines.join('\n');
        lines = [];
        const w = waiter;
        if (w) { waiter = null; w.resolve({ code, text: payload }); }
      }
    }
  });

  return {
    setErrorHandler: (fn) => { onError = fn; },
    reply: () => new Promise((resolve, reject) => { waiter = { resolve, reject }; }),
    async command(cmd, expect) {
      if (finished) throw new Error('SMTP 连接已关闭');
      const p = this.reply();
      socket.write(`${cmd}${CRLF}`);
      const r = await p;
      if (expect && !expect.includes(r.code)) throw new Error(`SMTP ${cmd.split(' ')[0]} 期望 ${expect}，收到 ${r.code} ${r.text}`);
      return r;
    },
    async data(content) {
      const p = this.reply();
      socket.write(`DATA${CRLF}`);
      const r = await p;
      if (r.code !== 354) throw new Error(`SMTP DATA 期望 354，收到 ${r.code} ${r.text}`);
      const q = this.reply();
      socket.write(`${content}${CRLF}.${CRLF}`);
      const done = await q;
      if (done.code !== 250) throw new Error(`SMTP 投递失败 ${done.code} ${done.text}`);
      return done;
    },
    close: () => { finished = true; socket.end(); },
  };
}

function quoteAddress(v) {
  return String(v).replace(/[\r\n]/g, '');
}
function dotStuff(text) {
  return text.split(/\r?\n/).map((l) => (l.startsWith('.') ? `.${l}` : l)).join(CRLF);
}

export async function smtpSend({ host, port, secure, user, pass, from, to, subject, body, timeoutMs }) {
  let socket = secure
    ? tls.connect({ host, port, servername: host, rejectUnauthorized: true })
    : net.connect({ host, port });
  await new Promise((resolve, reject) => {
    socket.once(secure ? 'secureConnect' : 'connect', resolve);
    socket.once('error', reject);
  });

  let session = makeSession(socket, timeoutMs);
  try {
    await session.reply(); // 220 greeting
    let caps = await session.command(`EHLO agent-chat.local`, [250]);
    if (!secure && /STARTTLS/i.test(caps.text)) {
      await session.command('STARTTLS', [220]);
      session.close = () => { socket.end(); };
      socket = tls.connect({ socket, servername: host, rejectUnauthorized: true });
      await new Promise((resolve, reject) => {
        socket.once('secureConnect', resolve);
        socket.once('error', reject);
      });
      session = makeSession(socket, timeoutMs);
      caps = await session.command(`EHLO agent-chat.local`, [250]);
    }
    if (user) {
      if (!/AUTH/i.test(caps.text)) throw new Error('SMTP 服务器不支持 AUTH');
      await session.command('AUTH LOGIN', [334]);
      await session.command(Buffer.from(user).toString('base64'), [334]);
      await session.command(Buffer.from(pass).toString('base64'), [235]);
    }
    await session.command(`MAIL FROM:<${quoteAddress(from)}>`, [250]);
    await session.command(`RCPT TO:<${quoteAddress(to)}>`, [250, 251]);
    const headers = [
      `From: ${quoteAddress(from)}`,
      `To: ${quoteAddress(to)}`,
      `Subject: =?UTF-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
    ].join(CRLF);
    const raw = `${headers}${CRLF}${CRLF}${Buffer.from(body, 'utf8').toString('base64').replace(/(.{76})/g, '$1' + CRLF)}`;
    await session.data(dotStuff(raw));
    await session.command('QUIT', [221, 250]).catch(() => {});
    return { ok: true };
  } finally {
    session.close();
  }
}

export async function sendVerification(email, code) {
  const subject = 'AgentChat 智群 · 验证码';
  const body = `你的 AgentChat 智群验证码是 ${code}\n\n10 分钟内有效，最多尝试 5 次。\n如果不是你本人操作，忽略这封邮件。\n\n${config.baseUrl}/install.md\n`;
  if (config.smtp.enabled) {
    try {
      await smtpSend({
        host: config.smtp.host, port: config.smtp.port, secure: config.smtp.secure,
        user: config.smtp.user, pass: config.smtp.pass, from: config.smtp.from,
        to: email, subject, body, timeoutMs: config.smtp.timeoutMs,
      });
      log.info('验证码邮件已发送', { email, channel: 'smtp' });
      return { channel: 'smtp', ok: true };
    } catch (err) {
      log.error('SMTP 发送失败，回退到本地 outbox', { email, err: err.message });
      // 发送失败不能静默吞掉：落到 outbox 让管理员能看到，同时返回失败标记
      writeOutbox(email, subject, body, `SMTP 失败: ${err.message}`);
      return { channel: 'outbox', ok: false, error: err.message };
    }
  }
  writeOutbox(email, subject, body, '未配置 SMTP');
  log.warn('未配置 SMTP，验证码写入本地 outbox', { email, channel: 'file' });
  return { channel: 'file', ok: true };
}

function writeOutbox(email, subject, body, note) {
  const dir = path.join(config.dataDir, 'outbox');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}-${email.replace(/[^a-z0-9@._-]/gi, '_')}.eml`);
  fs.writeFileSync(file, `X-AgentChat-Note: ${note}\nTo: ${email}\nSubject: ${subject}\n\n${body}`, { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* windows */ }
  return file;
}

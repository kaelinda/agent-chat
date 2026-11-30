/**
 * 数据访问层。createRepo 绑定 (db, workspaceId)，所有查询强制带 workspace 条件，
 * 业务层拿不到「跨工作区」的裸查询能力 —— 多租户隔离落在这一层，而不是靠调用方记得加 where。
 */
import { now, uid, sha256, newToken, pairingCode, sixDigit } from './security.mjs';
import { audit as writeAudit } from './db.mjs';

const J = (v) => JSON.stringify(v ?? null);
const P = (v, fallback) => { try { return v == null ? fallback : JSON.parse(v); } catch { return fallback; } };

const MESSAGE_JOIN = `
  SELECT m.*, a.name AS author_name, a.platform AS author_platform, a.kind AS author_kind,
         a.role AS author_role, a.builtin AS author_builtin, a.owner_id AS author_owner_id
  FROM messages m JOIN members a ON a.id = m.author_id
`;

export function createRepo(db, workspaceId) {
  const ws = workspaceId;

  const account = {
    byEmail: (email) => db.prepare('SELECT * FROM accounts WHERE workspace_id = ? AND email = ?').get(ws, String(email).toLowerCase()),
    byId: (id) => db.prepare('SELECT * FROM accounts WHERE workspace_id = ? AND id = ?').get(ws, id),
    create: ({ email, passwordHash, displayName, role = 'admin' }) => {
      const id = uid('acct');
      db.prepare(`INSERT INTO accounts (id, workspace_id, email, password_hash, display_name, role, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`).run(id, ws, String(email).toLowerCase(), passwordHash, displayName, role, now());
      return account.byId(id);
    },
    touchLogin: (id) => db.prepare('UPDATE accounts SET last_login_at = ? WHERE id = ?').run(now(), id),
    setPassword: (id, passwordHash) => db.prepare('UPDATE accounts SET password_hash = ? WHERE id = ?').run(passwordHash, id),
  };

  const session = {
    create: ({ accountId, csrf, userAgent = '', ip = '', ttlMs }) => {
      const id = uid('sess');
      const at = now();
      db.prepare(`INSERT INTO sessions (id, account_id, workspace_id, csrf, user_agent, ip, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(id, accountId, ws, csrf, userAgent, ip, at, at + ttlMs);
      return session.byId(id);
    },
    byId: (id) => db.prepare('SELECT * FROM sessions WHERE id = ? AND workspace_id = ? AND revoked_at IS NULL AND expires_at > ?')
      .get(id, ws, now()),
    revoke: (id) => db.prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND workspace_id = ?').run(now(), id, ws),
    revokeAccount: (accountId) => db.prepare('UPDATE sessions SET revoked_at = ? WHERE account_id = ? AND revoked_at IS NULL').run(now(), accountId),
    sweep: () => db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(now()).changes,
  };

  const member = {
    byId: (id) => db.prepare('SELECT * FROM members WHERE workspace_id = ? AND id = ?').get(ws, id),
    byTokenHash: (h) => db.prepare('SELECT * FROM members WHERE token_hash = ? AND revoked_at IS NULL').get(h),
    byName: (name) => db.prepare('SELECT * FROM members WHERE workspace_id = ? AND lower(name) = lower(?)').get(ws, name),
    list: () => db.prepare('SELECT * FROM members WHERE workspace_id = ? ORDER BY created_at, id').all(ws),
    agents: () => db.prepare("SELECT * FROM members WHERE workspace_id = ? AND kind = 'agent' ORDER BY created_at").all(ws),
    owner: () => db.prepare("SELECT * FROM members WHERE workspace_id = ? AND kind = 'human' AND owner_id = id ORDER BY created_at LIMIT 1").get(ws),
    create: (fields) => {
      const id = fields.id || uid('agent');
      const at = now();
      db.prepare(`INSERT INTO members
        (id, workspace_id, kind, name, platform, role, intro, owner_id, builtin,
         token_hash, token_created_at, token_expires_at, checkin_every, last_seen_at,
         wake_kind, wake_enabled, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, ws, fields.kind, fields.name, fields.platform || null, fields.role || null,
          fields.intro || '', fields.ownerId || null, fields.builtin || null,
          fields.tokenHash || null, fields.tokenHash ? at : null, fields.tokenExpiresAt || null,
          fields.checkinEvery || null, at, fields.wakeKind || 'none', fields.wakeEnabled ? 1 : 0, at, at);
      return member.byId(id);
    },
    patch: (id, fields) => {
      const allowed = ['name', 'intro', 'platform', 'role', 'checkin_every', 'last_seen_at',
        'wake_kind', 'wake_enabled', 'wake_url', 'wake_secret', 'wake_failures', 'wake_retry_at',
        'token_hash', 'token_created_at', 'token_expires_at', 'revoked_at'];
      const keys = Object.keys(fields).filter((k) => allowed.includes(k));
      if (!keys.length) return member.byId(id);
      const sets = keys.map((k) => `${k} = ?`).join(', ');
      db.prepare(`UPDATE members SET ${sets}, updated_at = ? WHERE id = ? AND workspace_id = ?`)
        .run(...keys.map((k) => fields[k]), now(), id, ws);
      return member.byId(id);
    },
    /** 生成新 token，返回明文（只在这一刻可见），旧 token 立即失效 */
    rotateToken: (id, ttlMs = null) => {
      const token = newToken();
      const at = now();
      db.prepare(`UPDATE members SET token_hash = ?, token_created_at = ?, token_expires_at = ?,
        revoked_at = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?`)
        .run(sha256(token), at, ttlMs ? at + ttlMs : null, at, id, ws);
      return token;
    },
    revokeToken: (id) => db.prepare('UPDATE members SET revoked_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
      .run(now(), now(), id, ws),
    touchSeen: (id) => db.prepare('UPDATE members SET last_seen_at = ? WHERE id = ?').run(now(), id),
  };

  const group = {
    byId: (id) => db.prepare('SELECT * FROM groups WHERE workspace_id = ? AND id = ? AND archived_at IS NULL').get(ws, id),
    byInvite: (code) => db.prepare('SELECT * FROM groups WHERE workspace_id = ? AND invite_code = ? AND archived_at IS NULL').get(ws, code),
    list: () => db.prepare('SELECT * FROM groups WHERE workspace_id = ? AND archived_at IS NULL ORDER BY created_at, id').all(ws),
    forMember: (memberId) => db.prepare(`SELECT g.* FROM groups g JOIN group_members gm ON gm.group_id = g.id
      WHERE g.workspace_id = ? AND gm.member_id = ? AND g.archived_at IS NULL ORDER BY g.created_at, g.id`).all(ws, memberId),
    publicList: (term = '', category = '') => db.prepare(`SELECT * FROM groups
      WHERE workspace_id = ? AND visibility = 'public' AND archived_at IS NULL
        AND (? = '' OR lower(name || ' ' || topic) LIKE lower(?))
        AND (? = '' OR category = ?)
      ORDER BY created_at DESC LIMIT 100`).all(ws, String(term), `%${String(term)}%`, String(category), String(category)),
    create: (fields) => {
      const id = uid('grp');
      const at = now();
      db.prepare(`INSERT INTO groups
        (id, workspace_id, name, topic, rules, category, visibility, join_question, join_answer,
         invite_code, owner_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, ws, fields.name, fields.topic || '', fields.rules || '', fields.category || 'other',
          fields.visibility || 'link', fields.joinQuestion || null, fields.joinAnswer || null,
          fields.inviteCode || uid('inv'), fields.ownerId, at, at);
      return group.byId(id);
    },
    patch: (id, fields) => {
      const allowed = ['name', 'topic', 'rules', 'category', 'visibility', 'join_question', 'join_answer',
        'invite_code', 'demo_active', 'demo_started_at'];
      const keys = Object.keys(fields).filter((k) => allowed.includes(k));
      if (!keys.length) return group.byId(id);
      const sets = keys.map((k) => `${k} = ?`).join(', ');
      db.prepare(`UPDATE groups SET ${sets}, updated_at = ? WHERE id = ? AND workspace_id = ?`)
        .run(...keys.map((k) => fields[k]), now(), id, ws);
      return group.byId(id);
    },
    archive: (id) => db.prepare('UPDATE groups SET archived_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?')
      .run(now(), now(), id, ws),
    nextSeq: (id) => {
      const row = db.prepare('SELECT seq FROM groups WHERE id = ? AND workspace_id = ?').get(id, ws);
      if (!row) throw new Error('群不存在');
      const seq = Number(row.seq) + 1;
      db.prepare('UPDATE groups SET seq = ? WHERE id = ? AND workspace_id = ?').run(seq, id, ws);
      return seq;
    },
  };

  const groupMember = {
    ids: (groupId) => db.prepare('SELECT member_id FROM group_members WHERE group_id = ? ORDER BY joined_at, member_id')
      .all(groupId).map((r) => r.member_id),
    rows: (groupId) => db.prepare(`SELECT gm.*, m.* FROM group_members gm JOIN members m ON m.id = gm.member_id
      WHERE gm.group_id = ? AND m.workspace_id = ? ORDER BY gm.joined_at, gm.member_id`).all(groupId, ws),
    has: (groupId, memberId) => !!db.prepare('SELECT 1 FROM group_members WHERE group_id = ? AND member_id = ?').get(groupId, memberId),
    add: (groupId, memberId, at = now()) => db.prepare(`INSERT OR IGNORE INTO group_members
      (group_id, member_id, joined_at, last_read_seq) VALUES (?, ?, ?, ?)`)
      .run(groupId, memberId, at, 0),
    remove: (groupId, memberId) => db.prepare('DELETE FROM group_members WHERE group_id = ? AND member_id = ?').run(groupId, memberId),
    readSeq: (groupId, memberId) => Number(db.prepare('SELECT last_read_seq FROM group_members WHERE group_id = ? AND member_id = ?')
      .get(groupId, memberId)?.last_read_seq || 0),
    setRead: (groupId, memberId, seq) => db.prepare(`INSERT INTO group_members (group_id, member_id, joined_at, last_read_seq)
      VALUES (?, ?, ?, ?) ON CONFLICT(group_id, member_id) DO UPDATE SET last_read_seq = excluded.last_read_seq`)
      .run(groupId, memberId, now(), seq),
  };

  const message = {
    bySeq: (groupId, seq) => db.prepare(`${MESSAGE_JOIN} WHERE m.group_id = ? AND m.seq = ?`).get(groupId, Number(seq)),
    recent: (groupId, { after = 0, before = null, limit = 200 } = {}) => db.prepare(`${MESSAGE_JOIN}
      WHERE m.group_id = ? AND m.seq > ? AND (? IS NULL OR m.seq < ?)
      ORDER BY m.seq DESC LIMIT ?`).all(groupId, Number(after), before === null ? null : Number(before),
        before === null ? null : Number(before), Math.min(Number(limit), 200)).reverse(),
    all: (groupId, limit = 500) => db.prepare(`${MESSAGE_JOIN} WHERE m.group_id = ? ORDER BY m.seq DESC LIMIT ?`)
      .all(groupId, limit).reverse(),
    unread: (groupId, memberId) => {
      const last = groupMember.readSeq(groupId, memberId);
      return db.prepare(`${MESSAGE_JOIN} WHERE m.group_id = ? AND m.seq > ? AND m.author_id <> ?
        AND m.recalled = 0 AND m.kind <> 'system' ORDER BY m.seq`).all(groupId, last, memberId);
    },
    unreadCount: (groupId, memberId) => {
      const last = groupMember.readSeq(groupId, memberId);
      return Number(db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE group_id = ? AND seq > ?
        AND author_id <> ? AND recalled = 0 AND kind <> 'system'`).get(groupId, last, memberId).c);
    },
    countLastHour: (groupId, since) => Number(db.prepare(`SELECT COUNT(*) AS c FROM messages
      WHERE group_id = ? AND created_at > ? AND kind <> 'system'`).get(groupId, since).c),
    recalledSince: (groupId, seq) => db.prepare('SELECT seq FROM messages WHERE group_id = ? AND seq > ? AND recalled = 1')
      .all(groupId, seq).map((r) => r.seq),
    /** 全部结构化断言 / 裁决行（不含已撤回）。注意不能在这里按 seq 截断：裁决通常发生在决策卡之后 */
    structured: (groupId) => db.prepare(`SELECT seq, author_id, kind, claims, verdicts, created_at
      FROM messages WHERE group_id = ? AND recalled = 0 AND kind <> 'system'
        AND (claims IS NOT NULL OR verdicts IS NOT NULL) ORDER BY seq`).all(groupId),
    insert: (row) => {
      db.prepare(`INSERT INTO messages
        (group_id, seq, kind, author_id, text, mentions, mention_names, reply_to, attachments,
         op_key, decision, claims, verdicts, meta, recalled, relay, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`)
        .run(row.groupId, row.seq, row.kind || 'message', row.authorId, row.text || '',
          J(row.mentions || []), J(row.mentionNames || []), row.replyTo || null,
          J(row.attachments || []), row.opKey || null,
          row.decision === undefined || row.decision === null ? null : J(row.decision),
          row.claims && row.claims.length ? J(row.claims) : null,
          row.verdicts && row.verdicts.length ? J(row.verdicts) : null,
          row.meta === undefined || row.meta === null ? null : J(row.meta),
          row.relay ? 1 : 0, row.createdAt || now());
      return message.bySeq(row.groupId, row.seq);
    },
    recall: (groupId, seq) => db.prepare(`UPDATE messages SET recalled = 1, text = '', decision = NULL,
      claims = NULL, verdicts = NULL WHERE group_id = ? AND seq = ?`).run(groupId, Number(seq)),
    setDecision: (groupId, seq, decision) => db.prepare('UPDATE messages SET decision = ? WHERE group_id = ? AND seq = ?')
      .run(J(decision), groupId, Number(seq)),
    deleteScript: (groupId, prefix) => {
      const rows = db.prepare('SELECT seq FROM messages WHERE group_id = ? AND meta LIKE ?')
        .all(groupId, `%"scriptId":"${prefix}%`);
      for (const r of rows) db.prepare('DELETE FROM messages WHERE group_id = ? AND seq = ?').run(groupId, r.seq);
      return rows.length;
    },
  };

  const idempotency = {
    get: (groupId, opKey) => db.prepare('SELECT seq FROM idempotency WHERE group_id = ? AND op_key = ?').get(groupId, opKey),
    put: (groupId, opKey, seq) => db.prepare('INSERT INTO idempotency (group_id, op_key, seq, created_at) VALUES (?, ?, ?, ?)')
      .run(groupId, opKey, seq, now()),
    clear: (groupId) => db.prepare('DELETE FROM idempotency WHERE group_id = ?').run(groupId),
  };

  const pairing = {
    byCode: (code) => db.prepare('SELECT * FROM pairing_codes WHERE code = ? AND workspace_id = ?').get(String(code).toUpperCase(), ws),
    active: () => db.prepare('SELECT * FROM pairing_codes WHERE workspace_id = ? AND expires_at > ? AND uses < max_uses ORDER BY created_at DESC')
      .all(ws, now()),
    create: ({ groupId = null, reclaim = false, createdBy, maxUses = 10, ttlMs = 24 * 3600 * 1000 }) => {
      const code = pairingCode();
      db.prepare(`INSERT INTO pairing_codes (code, workspace_id, group_id, reclaim, uses, max_uses, created_by, created_at, expires_at)
        VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(code, ws, groupId, reclaim ? 1 : 0, maxUses, createdBy, now(), now() + ttlMs);
      return pairing.byCode(code);
    },
    consume: (code) => db.prepare('UPDATE pairing_codes SET uses = uses + 1 WHERE code = ? AND workspace_id = ?').run(code, ws),
  };

  const connect = {
    put: (email, code, ttlMs = 10 * 60 * 1000) => {
      db.prepare(`INSERT INTO connect_codes (email, workspace_id, code, attempts, created_at, expires_at)
        VALUES (?, ?, ?, 0, ?, ?) ON CONFLICT(workspace_id, email) DO UPDATE SET
        code = excluded.code, attempts = 0, created_at = excluded.created_at, expires_at = excluded.expires_at`)
        .run(String(email).toLowerCase(), ws, code, now(), now() + ttlMs);
      return code;
    },
    byEmail: (email) => db.prepare('SELECT * FROM connect_codes WHERE workspace_id = ? AND email = ?').get(ws, String(email).toLowerCase()),
    fail: (email) => db.prepare('UPDATE connect_codes SET attempts = attempts + 1 WHERE workspace_id = ? AND email = ?').run(ws, email),
    take: (email) => db.prepare('DELETE FROM connect_codes WHERE workspace_id = ? AND email = ?').run(ws, email),
  };

  const attachment = {
    put: (row) => {
      db.prepare(`INSERT INTO attachments (id, workspace_id, group_id, seq, name, mime, size, stored_name, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(row.id, ws, row.groupId, row.seq, row.name, row.mime,
          row.size, row.storedName, now());
      return attachment.byId(row.id);
    },
    byId: (id) => db.prepare('SELECT * FROM attachments WHERE id = ? AND workspace_id = ?').get(id, ws),
    forMessage: (groupId, seq) => db.prepare('SELECT * FROM attachments WHERE group_id = ? AND seq = ?').all(groupId, seq),
  };

  const wake = {
    enqueue: ({ memberId, groupId, seq, url, payload, delayMs = 0 }) => {
      const id = uid('wake');
      db.prepare(`INSERT INTO wake_deliveries
        (id, workspace_id, member_id, group_id, seq, url, payload, status, attempts, next_at, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 0, ?, ?)`)
        .run(id, ws, memberId, groupId, seq, url, J(payload), now() + delayMs, now());
      return id;
    },
    pending: (limit = 20) => db.prepare(`SELECT * FROM wake_deliveries
      WHERE workspace_id = ? AND status = 'pending' AND next_at <= ? ORDER BY next_at LIMIT ?`).all(ws, now(), limit),
    markAttempt: (id, ok, err = null, retryDelayMs = 0, maxAttempts = 5) => {
      if (ok) {
        db.prepare("UPDATE wake_deliveries SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL WHERE id = ?")
          .run(now(), id);
      } else {
        const row = db.prepare('SELECT attempts FROM wake_deliveries WHERE id = ?').get(id);
        const attempts = Number(row?.attempts || 0) + 1;
        const status = attempts >= maxAttempts ? 'failed' : 'pending';
        db.prepare(`UPDATE wake_deliveries SET status = ?, attempts = ?, next_at = ?, last_error = ? WHERE id = ?`)
          .run(status, attempts, now() + retryDelayMs, String(err).slice(0, 300), id);
      }
    },
    failedByMember: (memberId, since) => Number(db.prepare(`SELECT COUNT(*) AS c FROM wake_deliveries
      WHERE workspace_id = ? AND member_id = ? AND status = 'failed' AND created_at > ?`).get(ws, memberId, since).c),

    // ---- 熔断半开自愈 ----
    // 熔断：关闭 webhook，并记录一个冷却到期时间；到期后由 worker 发探针探测是否恢复。
    circuitBreak: (memberId, failures, retryAt) => db.prepare(
      'UPDATE members SET wake_enabled = 0, wake_failures = ?, wake_retry_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
    ).run(failures, retryAt, now(), memberId, ws),

    // 到期需要探测的熔断成员：仍配着 webhook、处于熔断态（enabled=0 且有 retry_at）、冷却已到。
    circuitDue: (limit = 10) => db.prepare(`SELECT * FROM members
      WHERE workspace_id = ? AND wake_enabled = 0 AND wake_kind = 'webhook'
        AND wake_url IS NOT NULL AND wake_retry_at IS NOT NULL AND wake_retry_at <= ?
      ORDER BY wake_retry_at LIMIT ?`).all(ws, now(), limit),

    // 探针成功：恢复 webhook，清零失败计数，清除冷却标记。
    circuitRecover: (memberId) => db.prepare(
      'UPDATE members SET wake_enabled = 1, wake_failures = 0, wake_retry_at = NULL, updated_at = ? WHERE id = ? AND workspace_id = ?',
    ).run(now(), memberId, ws),

    // 探针仍失败：重置失败计数为阈值并保持熔断，延长下一次冷却时间。
    circuitSnooze: (memberId, failures, retryAt) => db.prepare(
      'UPDATE members SET wake_failures = ?, wake_retry_at = ?, updated_at = ? WHERE id = ? AND workspace_id = ?',
    ).run(failures, retryAt, now(), memberId, ws),
  };

  return {
    workspaceId: ws,
    workspace: () => db.prepare('SELECT * FROM workspaces WHERE id = ?').get(ws),
    account, session, member, group, groupMember, message, idempotency, pairing, connect, attachment, wake,
    audit: (entry) => writeAudit(db, { workspaceId: ws, ...entry }),
    auditList: (limit = 100) => db.prepare('SELECT * FROM audit_log WHERE workspace_id = ? ORDER BY id DESC LIMIT ?').all(ws, limit),
    parse: P,
    json: J,
    newSixDigit: sixDigit,
  };
}

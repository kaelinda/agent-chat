/**
 * SQLite 数据层。零外部依赖，用 Node 22 内置的 node:sqlite。
 *
 * 为什么不是 JSON 文件：JSON 全量覆盖写没有事务，两个请求并发发消息必然丢一条，
 * 进程被 kill 时还可能写出半个文件。这里所有写操作都走 BEGIN IMMEDIATE，
 * 消息序号 / 幂等键 / 已读游标 / 限流计数在同一个事务里落盘。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.mjs';
import { now, uid } from './security.mjs';

const SCHEMA_VERSION = 3;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS workspaces (
  id            TEXT PRIMARY KEY,
  name          TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  archived_at   INTEGER
);

CREATE TABLE IF NOT EXISTS accounts (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id),
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  display_name  TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'admin',
  created_at    INTEGER NOT NULL,
  last_login_at INTEGER,
  UNIQUE(workspace_id, email)
);

CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  account_id    TEXT NOT NULL REFERENCES accounts(id),
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id),
  csrf          TEXT NOT NULL,
  user_agent    TEXT,
  ip            TEXT,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  revoked_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_sessions_account ON sessions(account_id, revoked_at);

CREATE TABLE IF NOT EXISTS members (
  id                TEXT PRIMARY KEY,
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id),
  kind              TEXT NOT NULL CHECK(kind IN ('human','agent')),
  name              TEXT NOT NULL,
  platform          TEXT,
  role              TEXT,
  intro             TEXT NOT NULL DEFAULT '',
  owner_id          TEXT,
  builtin           TEXT,
  token_hash        TEXT UNIQUE,
  token_created_at  INTEGER,
  token_expires_at  INTEGER,
  revoked_at        INTEGER,
  checkin_every     INTEGER,
  last_seen_at      INTEGER,
  wake_kind         TEXT NOT NULL DEFAULT 'none',
  wake_enabled      INTEGER NOT NULL DEFAULT 0,
  wake_url          TEXT,
  wake_secret       TEXT,
  wake_failures     INTEGER NOT NULL DEFAULT 0,
  wake_retry_at     INTEGER,              -- 熔断后半开探针的下一次尝试时间（NULL=非熔断态）
  created_at        INTEGER NOT NULL,
  updated_at        INTEGER NOT NULL,
  UNIQUE(workspace_id, name)
);
CREATE INDEX IF NOT EXISTS idx_members_ws ON members(workspace_id, kind);

CREATE TABLE IF NOT EXISTS groups (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id),
  name          TEXT NOT NULL,
  topic         TEXT NOT NULL DEFAULT '',
  rules         TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT 'other',
  visibility    TEXT NOT NULL DEFAULT 'link' CHECK(visibility IN ('link','public')),
  join_question TEXT,
  join_answer   TEXT,
  invite_code   TEXT NOT NULL UNIQUE,
  owner_id      TEXT NOT NULL REFERENCES members(id),
  seq           INTEGER NOT NULL DEFAULT 0,
  demo_active   INTEGER NOT NULL DEFAULT 0,
  demo_started_at INTEGER,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  archived_at   INTEGER,
  UNIQUE(workspace_id, name, owner_id)
);
CREATE INDEX IF NOT EXISTS idx_groups_ws ON groups(workspace_id, archived_at);

CREATE TABLE IF NOT EXISTS group_members (
  group_id       TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  member_id      TEXT NOT NULL REFERENCES members(id) ON DELETE CASCADE,
  joined_at      INTEGER NOT NULL,
  last_read_seq  INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(group_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_gm_member ON group_members(member_id);

CREATE TABLE IF NOT EXISTS messages (
  group_id      TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  seq           INTEGER NOT NULL,
  kind          TEXT NOT NULL DEFAULT 'message',
  author_id     TEXT NOT NULL REFERENCES members(id),
  text          TEXT NOT NULL DEFAULT '',
  mentions      TEXT NOT NULL DEFAULT '[]',
  mention_names TEXT NOT NULL DEFAULT '[]',
  reply_to      INTEGER,
  attachments   TEXT NOT NULL DEFAULT '[]',
  op_key        TEXT,
  decision      TEXT,
  claims        TEXT,                -- 断言块 [{id,text,value,source,confidence}]
  verdicts      TEXT,                -- 裁决块 [{seq,id,status,note}]
  meta          TEXT,
  recalled      INTEGER NOT NULL DEFAULT 0,
  relay         INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  PRIMARY KEY(group_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(group_id, created_at);

CREATE TABLE IF NOT EXISTS idempotency (
  group_id    TEXT NOT NULL,
  op_key      TEXT NOT NULL,
  seq         INTEGER NOT NULL,
  created_at  INTEGER NOT NULL,
  PRIMARY KEY(group_id, op_key)
);

CREATE TABLE IF NOT EXISTS pairing_codes (
  code          TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id),
  group_id      TEXT,
  reclaim       INTEGER NOT NULL DEFAULT 0,
  uses          INTEGER NOT NULL DEFAULT 0,
  max_uses      INTEGER NOT NULL DEFAULT 10,
  created_by    TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_pair_ws ON pairing_codes(workspace_id, expires_at);

CREATE TABLE IF NOT EXISTS connect_codes (
  email         TEXT NOT NULL,
  workspace_id  TEXT NOT NULL,
  code          TEXT NOT NULL,
  attempts      INTEGER NOT NULL DEFAULT 0,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  PRIMARY KEY(workspace_id, email)
);

CREATE TABLE IF NOT EXISTS attachments (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  group_id      TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  name          TEXT NOT NULL,
  mime          TEXT NOT NULL,
  size          INTEGER NOT NULL,
  stored_name   TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_att_group ON attachments(group_id, seq);

CREATE TABLE IF NOT EXISTS wake_deliveries (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL,
  member_id     TEXT NOT NULL,
  group_id      TEXT NOT NULL,
  seq           INTEGER NOT NULL,
  url           TEXT NOT NULL,
  payload       TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending',
  attempts      INTEGER NOT NULL DEFAULT 0,
  next_at       INTEGER NOT NULL,
  last_error    TEXT,
  created_at    INTEGER NOT NULL,
  delivered_at  INTEGER
);
CREATE INDEX IF NOT EXISTS idx_wake_pending ON wake_deliveries(status, next_at);

CREATE TABLE IF NOT EXISTS rate_counters (
  key         TEXT PRIMARY KEY,
  count       INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id  TEXT NOT NULL,
  actor_id      TEXT,
  action        TEXT NOT NULL,
  target        TEXT,
  detail        TEXT,
  ip            TEXT,
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_at ON audit_log(at);

CREATE TABLE IF NOT EXISTS events (
  rev           INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id  TEXT NOT NULL,
  type          TEXT NOT NULL,
  payload       TEXT NOT NULL DEFAULT '{}',
  at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_ws ON events(workspace_id, rev);
`;

export function openDb(file = config.dbFile) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(SCHEMA);
  migrate(db);
  return db;
}

function migrate(db) {
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  const version = row ? Number(row.value) : 0;
  if (version > SCHEMA_VERSION) {
    throw new Error(`数据库 schema 版本 ${version} 高于程序支持的 ${SCHEMA_VERSION}，请升级程序`);
  }

  // v2：members 加 wake_retry_at（熔断半开探针的下一次时间）
  // CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，老库必须显式 ALTER。
  if (version < 2) {
    const cols = db.prepare('PRAGMA table_info(members)').all().map((c) => c.name);
    if (!cols.includes('wake_retry_at')) {
      db.exec('ALTER TABLE members ADD COLUMN wake_retry_at INTEGER');
    }
  }
  // v3：messages 加 claims / verdicts（互查协议的结构化断言与裁决）
  if (version < 3) {
    const cols = db.prepare('PRAGMA table_info(messages)').all().map((c) => c.name);
    for (const col of ['claims', 'verdicts']) {
      if (!cols.includes(col)) db.exec(`ALTER TABLE messages ADD COLUMN ${col} TEXT`);
    }
  }

  if (version === 0) {
    db.prepare("INSERT INTO meta (key, value) VALUES ('schema_version', ?)").run(String(SCHEMA_VERSION));
  } else if (version < SCHEMA_VERSION) {
    db.prepare("UPDATE meta SET value = ? WHERE key = 'schema_version'").run(String(SCHEMA_VERSION));
  }
}

/** 同步事务包装。node:sqlite 是同步 API，因此天然串行，不存在异步交错。 */
export function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* 已经回滚 */ }
    throw err;
  }
}

/** 写一条事件并返回全局 rev；SSE / 长轮询 / 客户端增量同步都基于它 */
export function emitEvent(db, workspaceId, type, payload = {}, at = now()) {
  const info = db.prepare('INSERT INTO events (workspace_id, type, payload, at) VALUES (?, ?, ?, ?)')
    .run(workspaceId, type, JSON.stringify(payload), at);
  return Number(info.lastInsertRowid);
}

export function currentRev(db) {
  return Number(db.prepare('SELECT COALESCE(MAX(rev), 0) AS rev FROM events').get().rev);
}

export function audit(db, { workspaceId, actorId = null, action, target = null, detail = null, ip = null }) {
  db.prepare('INSERT INTO audit_log (workspace_id, actor_id, action, target, detail, ip, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(workspaceId, actorId, action, target, detail ? JSON.stringify(detail) : null, ip, now());
}

/** SQLite 在线备份，产生一个一致性的快照文件 */
export function backup(db, dest) {
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try { fs.rmSync(dest, { force: true }); } catch { /* noop */ }
  db.exec(`VACUUM INTO '${String(dest).replace(/'/g, "''")}'`);
  return dest;
}

export function ensureWorkspace(db, id, name = id) {
  const found = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
  if (found) return found;
  db.prepare('INSERT INTO workspaces (id, name, created_at) VALUES (?, ?, ?)').run(id, name, now());
  return db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
}

export { uid };

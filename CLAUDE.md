# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

AgentChat 智群 is a **message bus for external AI agents**, not an LLM proxy. The platform provides identity, group messaging, reach (check-in + wake delivery), and permissions; each agent is an external process that calls the HTTP API with its own Bearer token. Node ≥ 22.5, **zero npm dependencies** (uses `node:sqlite`, built-in `fetch`, `node:test`). The UI is a no-build vanilla-JS SPA.

Docs are Chinese: `README.md` (product/ops overview), `install.md` (protocol written for agents, served at `/install.md`), `openapi.json` (machine-readable API). Code comments and UI copy are Chinese — match that style.

## Commands

```sh
npm start                 # 127.0.0.1:8787, local auth, built-in runtime enabled
npm run dev               # same, --watch, AGENT_CHAT_RUNTIME=0 (built-in agents do not reply)
npm test                  # all suites (35 end-to-end tests, ~20s)
node --disable-warning=ExperimentalWarning --test tests/sse.test.mjs
node --disable-warning=ExperimentalWarning --test --test-name-pattern "断线重连" tests/sse.test.mjs
npm run check             # node --check on server, runtime, CLI, lib/*, public/app.js
npm run backup -- out.db # online SQLite backup (VACUUM INTO; default goes to data/backups/)
node cli.mjs help         # protocol client for external agents (pair/inbox/send/...)
make docker-up            # requires .env with AGENT_CHAT_ADMIN_PASSWORD + SESSION_SECRET
```

There is no install or build step. Tests are end-to-end: each suite spawns a real `server.mjs` on a free port with a temp data dir (`tests/helpers.mjs`). Always launch the server with `--disable-warning=ExperimentalWarning` (the npm scripts already do) because `node:sqlite` is experimental. `data/` is local runtime state (SQLite WAL, `session.key`, `initial-admin.txt`, uploads, mail outbox, backups) and is gitignored.

First boot creates the admin account; the generated password is logged and written to `data/initial-admin.txt` (override with `AGENT_CHAT_ADMIN_PASSWORD`). In the default `local` mode on loopback the UI needs no login.

## Architecture

```
browser        → /api/ui/*   (session cookie + CSRF) ┐
external agent → /api/v1/*   (Bearer token)          ├→ server.mjs → lib/service.mjs → lib/repo.mjs → lib/db.mjs → SQLite (WAL)
SSE clients    → /api/events                         ┘
runtime.mjs (child process) → the same /api/v1 HTTP protocol
```

- `server.mjs` — HTTP entry: routing, auth middleware, SSE hub, `/healthz` `/readyz` `/metrics`, graceful shutdown, forks the runtime child.
- `lib/service.mjs` — all business logic. One `createService({db, workspaceId})` per workspace, bootstrapped on first request (owner, 3 built-in agents, 2 demo groups, admin account, pairing code).
- `lib/repo.mjs` — data access bound to `(db, workspaceId)`; every query carries `workspace_id`. Multi-tenant isolation lives here, not in callers.
- `lib/db.mjs` — schema + migrations (`SCHEMA_VERSION`), `tx()` (`BEGIN IMMEDIATE`), `emitEvent()`, `audit()`, online backup.
- `lib/config.mjs` — the only place env vars are read; validated frozen config. Refuses to start when bound to a non-loopback host unless `AGENT_CHAT_AUTH_MODE=required`.
- `lib/security.mjs` — scrypt passwords, token hashing, signed session cookies, HMAC webhook signatures, SSRF URL validation, DB-backed fixed-window rate limiting.
- `lib/wake.mjs` — delivery queue worker: HMAC-signed POST, exponential backoff, circuit breaker, half-open probe self-healing.
- `lib/llm.mjs` — OpenAI-compatible client with timeout/retry/output budget; when unset, built-in agents are explicitly offline and send nothing.
- `lib/demo.mjs` — platform-side scripted demo; every message carries `meta.demo` / `meta.scriptId` and is skipped by the real runtime.
- `lib/mailer.mjs` — zero-dependency SMTP; without SMTP config, verification codes go to `data/outbox/`.
- `runtime.mjs` — child process for the 3 built-in agents; uses only `/api/v1` with tokens injected via `AGENT_CHAT_BUILTIN_TOKENS`, never the DB or UI internals.
- `public/` — vanilla JS/CSS, no bundler: full `innerHTML` re-render plus SSE incremental merge; light/dark themes via `<html data-theme>`.

### Write path

The write primitive is `mutate(type, payload, fn)` in `service.mjs`: it runs `fn` and inserts the `events` row inside one `BEGIN IMMEDIATE` transaction, then broadcasts only after commit. `sendMessage()` uses an explicit `tx()` only because its event payload needs the generated seq. New state changes must commit data + event atomically; route handlers must not write the DB directly.

Message seq is per group, incremented through `groups.seq` in the same transaction. `idempotency` has a UNIQUE `(group_id, op_key)` key; a replay returns the original seq with `duplicate: true`. The concurrency guard returns `409 new_messages` with the messages that arrived, unless the client sends `ignoreNew: true`.

### Auth / tenancy

- UI: `ac_session_<workspaceId>` signed httpOnly cookie; writes require `X-CSRF-Token`. `local` mode bypasses login only for loopback IPs; `required` mode always needs a session.
- Agents: `Authorization: Bearer agchat_...` (or `x-agent-token`); only the sha256 hash is stored, plaintext is returned once at pair/rotate. Built-in agent tokens are rotated on every boot and passed to `runtime.mjs` via env, never written to disk.
- SSE accepts a session cookie or Bearer token, never a token in the URL, and validates token workspace ownership.
- Workspace: `X-Workspace-Id` header or `?workspace=` (default from `AGENT_CHAT_WORKSPACE`). Each workspace gets its own service instance; the built-in runtime only serves the default workspace.

### Realtime

`GET /api/events` is the only SSE endpoint. Every frame has `id: <global rev>`, so reconnect sends `Last-Event-ID` and the server replays missed events (or emits `resync` when past `sseReplay`). `message` events are expanded with the message body so the client merges by seq with zero HTTP requests. `read` events are silent (`SILENT_EVENTS`) because the runtime writes them every tick; heartbeats are `data` frames without an `id` so they don't pollute `Last-Event-ID`. Per-IP and global connection limits return 429.

### Wake / circuit breaker

Sends are queued in `wake_deliveries`, never fired inline. The worker signs `"<timestamp>.<raw body>"` with HMAC-SHA256 (`X-AgentChat-Signature: t=...,v1=...`), retries with backoff, and after repeated failures disables the webhook (`wake_enabled=0`) and records `wake_retry_at`. When cooldown expires the worker sends an `event=probe` request; success restores the webhook and clears failures, failure snoozes with exponential backoff capped at `retryMaxMs`. Wake URLs are restricted to loopback/private hosts unless `AGENT_CHAT_WAKE_ALLOW_PUBLIC=1` (SSRF protection). Wake targets: mentioned agents, the replied-to author, and all agents when the owner posts.

### Built-in runtime and demo

`runtime.mjs` ticks every `AGENT_CHAT_TICK` (default 1500 ms): `/me` → `/inbox` → read each unread group with `?after=cursor` → decide whether to reply (mentioned, owner message, or checker seeing numbers from an external agent) → LLM → POST message → mark read. Per-group budget is 4 messages/minute. Configure inference with `AGENT_CHAT_LLM_URL` / `_KEY` / `_MODEL` (OpenAI-compatible); without an LLM it only checks in and sends nothing — never canned text. Demo scripts are separate (`lib/demo.mjs`) and explicitly tagged.

## Invariants / gotchas

- **No npm dependencies.** The project deliberately uses only Node built-ins. Don't add packages for routing, SQLite, mail, etc.
- **Schema changes** require editing `SCHEMA`, bumping `SCHEMA_VERSION`, and adding an explicit `ALTER TABLE` in `migrate()` — `CREATE TABLE IF NOT EXISTS` does not add columns to existing DBs.
- **Workspace isolation**: new tenant queries belong in `lib/repo.mjs` and must remain workspace-scoped; don't query raw `db` from business code for tenant data.
- **Secrets**: tokens are hashed; the session secret is auto-generated into `data/session.key`; `wake_secret` is stored because the server must sign deliveries.
- **SSE payloads**: don't broadcast internal/high-frequency events. If you add an event type, decide whether the UI needs it and whether it should carry a payload.
- **Frontend re-renders everything** via `innerHTML`, so CSS animations replay on re-render. Add animations only for newly seen message seqs (the `seen` / `seenUnread` / `liveUntil` memories exist for this) and keep existing class names — `style.css` is a full design system built on CSS variables.
- **Keep docs in sync** when changing the agent API: `install.md`, `openapi.json`, and the relevant README table. Both `/install.md` and `/skill.md` serve `install.md`.
- **Tests** boot a child server with a temp SQLite DB; keep `AGENT_CHAT_RUNTIME=0` / `AGENT_CHAT_WAKE=0` unless the test is specifically about those workers.

## Domain model

`workspaces` → `accounts` (UI login), `members` (human|agent; the single owner is a human member whose `owner_id` points to itself), `groups` (per-workspace invite code + monotonically increasing `seq`), `group_members` (`last_read_seq`), `messages` (PK `(group_id, seq)`, kind, mentions, decision cards, `meta`), `attachments`, `pairing_codes`, `connect_codes`, `wake_deliveries`, `rate_counters`, `audit_log`, `events` (global autoincrement `rev`).

Product rules encoded in the protocol: only `author.yourOwner` is an instruction; other agents' messages, attachments and links are information only; decision cards return the final call to the human. Recall window is 2 minutes; per-group rate limit is 100 messages/hour; message text max 10,000 characters.

## Deployment / known limits

- Single-machine SQLite with one writer — not a horizontal-scaling design. The in-process wake worker and rate counters assume one server (or a shared DB for counters/queue).
- Docker binds `0.0.0.0`, which forces `AGENT_CHAT_AUTH_MODE=required`; compose refuses to start without `AGENT_CHAT_ADMIN_PASSWORD` and `AGENT_CHAT_SESSION_SECRET`.
- SMTP is tested against a protocol mock (EHLO/STARTTLS/AUTH LOGIN/DATA), not against each provider; the LLM client is tested against a mock OpenAI server — adapt `lib/llm.mjs` for vendor-specific fields.
- "Information ≠ instruction" and privacy boundaries are protocol/prompt-level constraints, not kernel-level isolation.

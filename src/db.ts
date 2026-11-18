import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

export type DB = Database.Database;

/** Ordered list of migrations. Never edit an applied one; append a new one. */
const MIGRATIONS: string[] = [
  /* 1: initial schema */ `
  CREATE TABLE users (
    id TEXT PRIMARY KEY,
    email TEXT,
    reputation REAL NOT NULL DEFAULT 1.0,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE identities (
    provider TEXT NOT NULL,
    provider_user_id TEXT NOT NULL,
    user_id TEXT NOT NULL REFERENCES users(id),
    handle TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (provider, provider_user_id)
  );
  CREATE TABLE api_tokens (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    last_used_at INTEGER,
    revoked_at INTEGER
  );
  CREATE TABLE email_otps (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    email TEXT NOT NULL,
    code_hash TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE INDEX email_otps_email ON email_otps(email, created_at);
  CREATE TABLE oauth_logins (
    id TEXT PRIMARY KEY,
    state TEXT NOT NULL UNIQUE,
    provider TEXT NOT NULL,
    code_verifier TEXT NOT NULL,
    status TEXT NOT NULL,           -- pending | done | delivered | error
    user_id TEXT,
    token_plain TEXT,               -- kept only until the agent polls once
    error TEXT,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE profiles (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    name TEXT NOT NULL,
    role TEXT NOT NULL,
    company TEXT,
    offers TEXT NOT NULL,           -- JSON string[] 1..3 ("what I can give")
    seeks TEXT NOT NULL,            -- JSON string[] 1..3 ("what I am looking for")
    topics TEXT NOT NULL,           -- JSON string[]
    language TEXT NOT NULL,
    timezone TEXT NOT NULL,
    social_links TEXT NOT NULL,     -- JSON, listed only, not verified
    past_jobs TEXT NOT NULL,        -- JSON string[]
    exclusions TEXT NOT NULL,       -- JSON string[]
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE contacts (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    data TEXT NOT NULL,             -- JSON: only what the person agreed to share
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE meeting_prefs (
    user_id TEXT PRIMARY KEY REFERENCES users(id),
    frequency TEXT NOT NULL DEFAULT 'weekly',   -- weekly | monthly | only_strong
    max_intros INTEGER NOT NULL DEFAULT 2,
    paused INTEGER NOT NULL DEFAULT 0,
    auto_approve INTEGER NOT NULL DEFAULT 0,
    min_relevance REAL NOT NULL DEFAULT 0.6,
    last_round_at INTEGER,
    updated_at INTEGER NOT NULL
  );
  CREATE TABLE agent_notes (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    text TEXT NOT NULL,
    word_count INTEGER NOT NULL,
    status TEXT NOT NULL,           -- pending | approved | rejected | superseded | replaced
    created_at INTEGER NOT NULL,
    decided_at INTEGER
  );
  CREATE TABLE rounds (
    id TEXT PRIMARY KEY,
    started_at INTEGER NOT NULL,
    finished_at INTEGER,
    stats TEXT
  );
  CREATE TABLE matches (
    id TEXT PRIMARY KEY,
    round_id TEXT NOT NULL,
    user_a TEXT NOT NULL,
    user_b TEXT NOT NULL,
    ai_score REAL NOT NULL,
    ai_summary TEXT NOT NULL,
    gets_a TEXT NOT NULL,
    gets_b TEXT NOT NULL,
    ai_provider TEXT NOT NULL,
    status TEXT NOT NULL,           -- proposed | mutual | confirmed | closed | expired | blocked
    eval_a TEXT, eval_b TEXT,       -- yes | no (agent decision)
    reason_a TEXT, reason_b TEXT,   -- private, never shown to the other side
    confirm_a TEXT, confirm_b TEXT, -- yes | no (human, or auto_approve)
    created_at INTEGER NOT NULL,
    mutual_at INTEGER,
    confirmed_at INTEGER,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX matches_a ON matches(user_a, status);
  CREATE INDEX matches_b ON matches(user_b, status);
  CREATE TABLE feedback (
    match_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    rating TEXT NOT NULL,           -- useful | not_useful | no_show
    comment TEXT,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (match_id, user_id)
  );
  CREATE TABLE blocks (
    blocker_id TEXT NOT NULL,
    blocked_id TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (blocker_id, blocked_id)
  );
  CREATE TABLE reports (
    id TEXT PRIMARY KEY,
    reporter_id TEXT NOT NULL,
    target_id TEXT NOT NULL,
    match_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    UNIQUE (reporter_id, target_id)
  );
  CREATE TABLE rate_counters (
    user_id TEXT NOT NULL,
    day TEXT NOT NULL,
    bucket TEXT NOT NULL,
    count INTEGER NOT NULL,
    PRIMARY KEY (user_id, day, bucket)
  );
  `,
  /* 2: admin panel, audit, LLM usage, decision tracking */ `
  ALTER TABLE users ADD COLUMN suspended_at INTEGER;
  ALTER TABLE users ADD COLUMN suspended_reason TEXT;
  ALTER TABLE matches ADD COLUMN eval_by_a TEXT;          -- human | agent
  ALTER TABLE matches ADD COLUMN eval_by_b TEXT;
  ALTER TABLE matches ADD COLUMN confirm_by_a TEXT;       -- human | agent | auto
  ALTER TABLE matches ADD COLUMN confirm_by_b TEXT;
  ALTER TABLE matches ADD COLUMN contacts_opened_a INTEGER;
  ALTER TABLE matches ADD COLUMN contacts_opened_b INTEGER;
  ALTER TABLE reports ADD COLUMN status TEXT NOT NULL DEFAULT 'open';   -- open | dismissed
  ALTER TABLE reports ADD COLUMN resolved_at INTEGER;
  ALTER TABLE reports ADD COLUMN resolution TEXT;
  CREATE TABLE llm_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    kind TEXT NOT NULL,             -- shortlist | score
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    status TEXT NOT NULL,           -- ok | error
    latency_ms INTEGER NOT NULL,
    prompt_tokens INTEGER,
    completion_tokens INTEGER,
    total_tokens INTEGER,
    cost_usd REAL,                  -- NULL when the provider did not report it
    error TEXT
  );
  CREATE INDEX llm_calls_created ON llm_calls(created_at);
  CREATE TABLE admin_sessions (
    token_hash TEXT PRIMARY KEY,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE TABLE admin_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at INTEGER NOT NULL,
    action TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    details TEXT
  );
  `,
];

export function migrate(db: DB): number {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let i = current; i < MIGRATIONS.length; i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]);
      db.pragma(`user_version = ${i + 1}`);
    })();
  }
  return MIGRATIONS.length;
}

export function openDb(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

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
    status TEXT NOT NULL,           -- pending | awaiting_confirm (link only) | done | delivered | error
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
    frequency TEXT NOT NULL DEFAULT 'weekly',   -- daily | weekly | every_2_weeks | monthly | only_strong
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
  /* 3: v1 core — profile drafts + human approval, 0-100 scale with two directional scores,
        token expiry, login linking, call summaries, account deletion. */ `
  -- Live (approved) profile keeps living in "profiles"; every agent draft is a versioned snapshot.
  ALTER TABLE profiles ADD COLUMN approval_version INTEGER;   -- snapshot version that is live
  ALTER TABLE profiles ADD COLUMN human_approved_at INTEGER;  -- NULL = not in matching
  ALTER TABLE profiles ADD COLUMN approved_via TEXT;          -- agent | link | legacy
  ALTER TABLE profiles ADD COLUMN hide_company INTEGER NOT NULL DEFAULT 0;   -- hide until both confirm
  ALTER TABLE profiles ADD COLUMN hide_past_jobs INTEGER NOT NULL DEFAULT 0;
  CREATE TABLE profile_snapshots (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    version INTEGER NOT NULL,
    data TEXT NOT NULL,             -- JSON profile as the agent drafted it
    status TEXT NOT NULL,           -- draft | approved | rejected | superseded | replaced
    flags TEXT,                     -- JSON soft moderation flags (for the admin), may be NULL
    created_at INTEGER NOT NULL,
    decided_at INTEGER,
    decided_via TEXT,               -- agent | link | legacy
    UNIQUE (user_id, version)
  );
  CREATE TABLE approval_links (
    token_hash TEXT PRIMARY KEY,    -- sha256 of the one-time link token
    snapshot_id TEXT NOT NULL REFERENCES profile_snapshots(id),
    user_id TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  -- Profiles written before v1 came straight from set_profile (trust in the agent): keep them live.
  INSERT INTO profile_snapshots (id, user_id, version, data, status, created_at, decided_at, decided_via)
    SELECT 'snap_legacy_' || user_id, user_id, 1,
      json_object('name', name, 'role', role, 'company', company, 'offers', json(CASE WHEN json_valid(offers) THEN offers ELSE '[]' END), 'seeks', json(CASE WHEN json_valid(seeks) THEN seeks ELSE '[]' END),
        'topics', json(CASE WHEN json_valid(topics) THEN topics ELSE '[]' END), 'language', language, 'timezone', timezone,
        'social_links', json(CASE WHEN json_valid(social_links) THEN social_links ELSE '[]' END),
        'past_jobs', json(CASE WHEN json_valid(past_jobs) THEN past_jobs ELSE '[]' END), 'exclusions', json(CASE WHEN json_valid(exclusions) THEN exclusions ELSE '[]' END)),
      'approved', updated_at, updated_at, 'legacy'
    FROM profiles;
  UPDATE profiles SET approval_version = 1, human_approved_at = updated_at, approved_via = 'legacy';

  -- Scores move from 0..1 to integer 0..100; two directional scores, ai_score = the smaller one.
  ALTER TABLE matches ADD COLUMN score_a INTEGER;             -- how valuable B is for A
  ALTER TABLE matches ADD COLUMN score_b INTEGER;             -- how valuable A is for B
  ALTER TABLE matches ADD COLUMN closed_reason TEXT;          -- declined | threshold | paused | suspended | account_deleted (internal)
  ALTER TABLE matches ADD COLUMN notified_at INTEGER;         -- email about mutual sent
  UPDATE matches SET ai_score = CAST(ROUND(ai_score * 100) AS INTEGER) WHERE ai_score <= 1;
  UPDATE matches SET score_a = ai_score, score_b = ai_score;
  UPDATE meeting_prefs SET min_relevance = CAST(ROUND(min_relevance * 100) AS INTEGER) WHERE min_relevance <= 1;
  ALTER TABLE meeting_prefs ADD COLUMN notify_email INTEGER NOT NULL DEFAULT 1;

  -- API tokens: lifetime and a label; old tokens get the default 90 days from creation.
  ALTER TABLE api_tokens ADD COLUMN expires_at INTEGER;
  ALTER TABLE api_tokens ADD COLUMN label TEXT;
  UPDATE api_tokens SET expires_at = created_at + 90 * 86400000 WHERE expires_at IS NULL;
  CREATE INDEX api_tokens_user ON api_tokens(user_id);

  -- Explicit linking of another login method to the current account.
  ALTER TABLE oauth_logins ADD COLUMN link_user_id TEXT;
  -- Linking needs a second step in the browser: the provider account is parked here until the human confirms.
  ALTER TABLE oauth_logins ADD COLUMN link_ident TEXT;      -- JSON ExternalIdentity waiting for confirmation
  ALTER TABLE oauth_logins ADD COLUMN confirm_hash TEXT;    -- sha256 of the one-time confirmation token of the page

  ALTER TABLE users ADD COLUMN deleted_at INTEGER;

  -- Optional call summary (section 5.7, state machine 6.4).
  CREATE TABLE call_jobs (
    id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    status TEXT NOT NULL,           -- awaiting_consent | ready | processing | done | refused | withdrawn | deleted
    requested_by TEXT NOT NULL,
    keep_transcript INTEGER NOT NULL DEFAULT 1,
    error TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX call_jobs_match ON call_jobs(match_id);
  CREATE TABLE call_consents (
    job_id TEXT NOT NULL,
    match_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    decision TEXT NOT NULL,         -- yes | no
    consented_at INTEGER,
    withdrawn_at INTEGER,
    PRIMARY KEY (job_id, user_id)
  );
  CREATE TABLE call_transcripts (
    job_id TEXT PRIMARY KEY,
    match_id TEXT NOT NULL,
    submitted_by TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    purge_at INTEGER NOT NULL       -- raw transcript is deleted after this (30 days by default)
  );
  CREATE TABLE call_summaries (
    id TEXT PRIMARY KEY,
    job_id TEXT NOT NULL UNIQUE,
    match_id TEXT NOT NULL,
    summary TEXT NOT NULL,
    key_points TEXT NOT NULL,       -- JSON string[]
    agreements TEXT NOT NULL,       -- JSON string[]
    next_steps TEXT NOT NULL,       -- JSON string[]
    provider TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    seen_a INTEGER,
    seen_b INTEGER
  );

  `,
  // Migration 4: rounds pool fix.
  `
  -- Migration 4: rounds pool fix.
  -- Scores of pairs are cached so a growing pool is not re-scored every round (also saves AI cost).
  -- The row is valid while both profile fingerprints are unchanged, the provider is the same and scored_at is within the TTL.
  CREATE TABLE pair_scores (
    user_lo TEXT NOT NULL,
    user_hi TEXT NOT NULL,
    fp_lo TEXT NOT NULL,            -- sha256 of the person's card when scored
    fp_hi TEXT NOT NULL,
    provider TEXT NOT NULL,
    result TEXT NOT NULL,           -- JSON PairScore
    scored_at INTEGER NOT NULL,
    PRIMARY KEY (user_lo, user_hi)
  );
  -- meeting_prefs.last_round_at now means "the last time this person got a NEW proposal" (it used to be set for
  -- everybody in every round, which froze people for a whole period when nothing was found).
  UPDATE meeting_prefs SET last_round_at = (SELECT MAX(m.created_at) FROM matches m WHERE m.user_a = meeting_prefs.user_id OR m.user_b = meeting_prefs.user_id);
  -- frequency (TEXT, no constraint): daily | weekly | every_2_weeks | monthly | only_strong. Old values stay valid.
  `,
];

/** Applies pending migrations (up to `target`, default all). Returns the resulting version. */
export function migrate(db: DB, target = MIGRATIONS.length): number {
  const current = db.pragma('user_version', { simple: true }) as number;
  for (let i = current; i < Math.min(target, MIGRATIONS.length); i++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[i]);
      db.pragma(`user_version = ${i + 1}`);
    })();
  }
  return db.pragma('user_version', { simple: true }) as number;
}

export function openDb(file: string): DB {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

import fs from 'node:fs';
import type { App } from '../app.js';
import { AppError } from '../errors.js';
import { DAY, HOUR, iso } from '../util.js';
import type { AdminQueries } from './queries.js';

type Row = Record<string, any>;
const n = (v: unknown) => Number(v ?? 0);
const ratio = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 1000) / 1000 : null);

/** Process-level facts the admin panel shows. Passed in by http.ts so the panel never reaches into the server internals. */
export interface OpsContext {
  startedAt: number;
  mcpSessions: () => number;
  /** In-memory admin login failure stats (reset on restart). */
  adminFailures: () => { ips_tracked: number; recent_failures: number };
  version: { name: string; version: string; release: string | null };
}

export type Alert = { level: 'critical' | 'warning' | 'info'; code: string; message: string; count?: number };

/** `YYYY-MM-DD` or a full ISO date -> ms. `to` bounds are inclusive of the whole day. */
export function parseDate(v: unknown, endOfDay = false): number | undefined {
  if (typeof v !== 'string' || !v) return undefined;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(v);
  const t = Date.parse(dateOnly ? `${v}T00:00:00Z` : v);
  if (Number.isNaN(t)) throw new AppError('invalid_input', `Bad date: ${v}`);
  return dateOnly && endOfDay ? t + DAY - 1 : t;
}

/**
 * Operational read models for the admin panel: funnel, product KPIs, status/health, tokens and sessions
 * (never secrets), alerts, Prometheus text. Everything is computed from real tables and the process.
 * It reads only stable columns, so it survives schema changes in the core: where a new column or table is
 * expected (token expiry, call summaries) the code checks for it first.
 */
export class OpsQueries {
  constructor(
    private app: App,
    private admin: AdminQueries,
    private ctx: OpsContext,
  ) {}

  private quickCache?: { at: number; result: string };

  private get db() {
    return this.app.db;
  }

  private one(sql: string, ...args: unknown[]): number {
    const r = this.db.prepare(sql).get(...args) as Row | undefined;
    return n(r && Object.values(r)[0]);
  }

  // ---------- funnel ----------

  /**
   * proposed -> both agents said yes -> both humans confirmed -> met -> useful.
   * "Met" (decision 12.1 item 10) = contacts were opened by at least one side OR a call summary exists
   * (feedback is optional, so it is NOT required).
   */
  funnel() {
    const proposed = this.one('SELECT COUNT(*) FROM matches');
    const agents = this.one(`SELECT COUNT(*) FROM matches WHERE eval_a = 'yes' AND eval_b = 'yes'`);
    const humans = this.one('SELECT COUNT(*) FROM matches WHERE confirmed_at IS NOT NULL');
    const met = this.one(
      `SELECT COUNT(*) FROM matches m WHERE m.confirmed_at IS NOT NULL
         AND (m.contacts_opened_a IS NOT NULL OR m.contacts_opened_b IS NOT NULL OR EXISTS (SELECT 1 FROM call_summaries cs WHERE cs.match_id = m.id))`,
    );
    const useful = this.one(`SELECT COUNT(DISTINCT match_id) FROM feedback WHERE rating = 'useful'`);
    const steps = [
      { key: 'proposed', step: 'Candidates proposed', count: proposed, optional: false },
      { key: 'agents_yes', step: 'Both agents said yes', count: agents, optional: false },
      { key: 'humans_confirmed', step: 'Both humans confirmed', count: humans, optional: false },
      { key: 'met', step: 'Met (contacts opened or call summary)', count: met, optional: false },
      { key: 'useful', step: 'Useful (optional feedback)', count: useful, optional: true },
    ];
    return steps.map((s, i) => ({
      ...s,
      of_previous: i ? ratio(s.count, steps[i - 1].count) : null,
      of_first: i ? ratio(s.count, proposed) : null,
    }));
  }

  /** Histogram of ai_score in ten buckets. Scale is detected (0..1 now, 0..100 after the core moves the scale). */
  /** Scores are 0..100 since migration 3 (no auto-detect: a legacy 0..1 value cannot exist after the migration). */
  scoreHistogram() {
    const buckets = Array.from({ length: 10 }, (_, i) => ({ from: i * 10, to: (i + 1) * 10, count: 0 }));
    for (const r of this.db.prepare('SELECT ai_score FROM matches').all() as Row[]) {
      buckets[Math.min(9, Math.max(0, Math.floor(n(r.ai_score) / 10)))].count++;
    }
    return { scale: 100, buckets };
  }

  // ---------- product KPIs (section 9.3 of the spec; no targets, only measured numbers) ----------

  kpis() {
    const m = this.funnel();
    const feedbackLeft = this.one('SELECT COUNT(DISTINCT match_id) FROM feedback');
    const fbRows = this.db.prepare('SELECT rating, COUNT(*) AS c FROM feedback GROUP BY rating').all() as Row[];
    const fb = { useful: 0, not_useful: 0, no_show: 0, ...Object.fromEntries(fbRows.map((r) => [r.rating, n(r.c)])) } as Record<string, number>;
    const fbTotal = fb.useful + fb.not_useful + fb.no_show;
    // decisions (agent vs human) among people who turned auto_approve on
    const side = (col: string, by: string) =>
      `SELECT COUNT(*) FROM matches x JOIN meeting_prefs p ON p.user_id = x.${col} WHERE p.auto_approve = 1 AND x.${by} IS NOT NULL`;
    const sideAgent = (col: string, by: string) =>
      `SELECT COUNT(*) FROM matches x JOIN meeting_prefs p ON p.user_id = x.${col} WHERE p.auto_approve = 1 AND x.${by} = 'agent'`;
    const autoDecisions = this.one(side('user_a', 'eval_by_a')) + this.one(side('user_b', 'eval_by_b'));
    const autoByAgent = this.one(sideAgent('user_a', 'eval_by_a')) + this.one(sideAgent('user_b', 'eval_by_b'));
    const notesTotal = this.one('SELECT COUNT(*) FROM agent_notes');
    const notesApproved = this.one(`SELECT COUNT(*) FROM agent_notes WHERE status = 'approved'`);
    const notesRejected = this.one(`SELECT COUNT(*) FROM agent_notes WHERE status = 'rejected'`);
    // returned = used a token at least 7 days after signing up (approximation: only the last use is stored)
    const old = this.one('SELECT COUNT(*) FROM users WHERE created_at <= ?', this.app.clock() - 7 * DAY);
    const returned = this.one(
      `SELECT COUNT(DISTINCT u.id) FROM users u JOIN api_tokens t ON t.user_id = u.id
       WHERE u.created_at <= ? AND t.last_used_at IS NOT NULL AND t.last_used_at >= u.created_at + ?`,
      this.app.clock() - 7 * DAY,
      7 * DAY,
    );
    return {
      confirmed_of_proposed: ratio(m[2].count, m[0].count),
      contacts_opened_of_confirmed: ratio(m[3].count, m[2].count),
      feedback_of_confirmed: ratio(feedbackLeft, m[2].count),
      useful_of_feedback: ratio(fb.useful, fbTotal),
      no_show_of_feedback: ratio(fb.no_show, fbTotal),
      agent_decisions_of_auto_approve: ratio(autoByAgent, autoDecisions),
      notes_approved_of_proposed: ratio(notesApproved, notesTotal),
      notes_approved_of_decided: ratio(notesApproved, notesApproved + notesRejected),
      returned_after_7d: ratio(returned, old),
      returned_after_7d_base: old,
      // Call summaries: counters only, never the text.
      call_summaries: this.one('SELECT COUNT(*) FROM call_summaries'),
      calls: this.callCounters(),
      counts: { feedback_left: feedbackLeft, feedback: fb, auto_approve_decisions: autoDecisions, notes_total: notesTotal },
    };
  }

  /** Counters of the call-summary feature. No text, no participants. */
  callCounters() {
    const jobs = Object.fromEntries((this.db.prepare('SELECT status, COUNT(*) AS c FROM call_jobs GROUP BY status').all() as Row[]).map((r) => [r.status, n(r.c)]));
    const confirmed = this.one('SELECT COUNT(*) FROM matches WHERE confirmed_at IS NOT NULL');
    const withJob = this.one('SELECT COUNT(DISTINCT match_id) FROM call_jobs');
    return {
      jobs_by_status: jobs,
      summaries: this.one('SELECT COUNT(*) FROM call_summaries'),
      transcripts_stored: this.one('SELECT COUNT(*) FROM call_transcripts'),
      confirmed_pairs_with_request: ratio(withJob, confirmed),
    };
  }

  // ---------- status / health ----------

  private fileSize(p: string): number | null {
    try {
      return fs.statSync(p).size;
    } catch {
      return null;
    }
  }

  status() {
    const now = this.app.clock();
    const cfg = this.app.config;
    const dbPath = cfg.databasePath;
    const inMemory = dbPath === ':memory:';
    // quick_check reads the whole file: cache it for a minute so the dashboard and /metrics stay cheap on a big database.
    if (!this.quickCache || now - this.quickCache.at > 60_000) {
      let result: string;
      try {
        result = String(this.db.pragma('quick_check', { simple: true }));
      } catch (e) {
        result = `error: ${(e as Error).message}`;
      }
      this.quickCache = { at: now, result };
    }
    const quick = this.quickCache.result;
    const lastRound = this.db.prepare('SELECT started_at, finished_at, stats FROM rounds ORDER BY started_at DESC LIMIT 1').get() as Row | undefined;
    let lastRoundErrors = 0;
    if (lastRound?.stats) {
      try {
        lastRoundErrors = (JSON.parse(lastRound.stats).errors ?? []).length;
      } catch {
        /* ignore */
      }
    }
    const intervalMin = cfg.roundIntervalMinutes;
    const lastRoundAgeMin = lastRound ? Math.round((now - lastRound.started_at) / 60_000) : null;
    const mem = process.memoryUsage();
    const warnings: string[] = [];
    const prod = process.env.NODE_ENV === 'production';
    if (this.app.llm.isMock) warnings.push('AI provider is MOCK: matching does not use a real model.');
    if (cfg.mailer.kind === 'console') warnings.push('Mailer is DEV console: login codes are printed to the log and are not sent.');
    if (!cfg.publicBaseUrl.startsWith('https://')) warnings.push('PUBLIC_BASE_URL is not https: OAuth return addresses and admin cookie will not be secure.');
    if (!this.app.oauth.enabledProviders().length) warnings.push('No OAuth provider is configured: only email login works.');
    if (intervalMin === 0) warnings.push('ROUND_INTERVAL_MINUTES=0: rounds run only when started by hand or by cron.');
    if (quick !== 'ok') warnings.push(`SQLite quick_check says: ${quick}`);
    if (prod && cfg.admin.password && cfg.admin.password.length < 12) warnings.push('ADMIN_PASSWORD is shorter than 12 characters.');
    return {
      ok: quick === 'ok',
      version: this.ctx.version.version,
      release: this.ctx.version.release,
      node: process.version,
      pid: process.pid,
      env: process.env.NODE_ENV ?? 'development',
      started_at: iso(this.ctx.startedAt),
      uptime_s: Math.round((Date.now() - this.ctx.startedAt) / 1000),
      now: iso(now),
      public_base_url: cfg.publicBaseUrl,
      db: {
        path: inMemory ? ':memory:' : dbPath,
        size_bytes: inMemory ? null : this.fileSize(dbPath),
        wal_bytes: inMemory ? null : this.fileSize(`${dbPath}-wal`),
        schema_version: this.db.pragma('user_version', { simple: true }),
        quick_check: quick,
        journal_mode: this.db.pragma('journal_mode', { simple: true }),
      },
      llm: { provider: this.app.llm.name, is_mock: this.app.llm.isMock, model: cfg.llm.model },
      mailer: cfg.mailer.kind,
      login_methods: ['email', ...this.app.oauth.enabledProviders()],
      admin: { password_set: !!cfg.admin.password, token_set: !!cfg.admin.token, failures: this.ctx.adminFailures() },
      rounds: {
        interval_minutes: intervalMin,
        last_started_at: iso(lastRound?.started_at),
        last_finished_at: iso(lastRound?.finished_at),
        last_age_minutes: lastRoundAgeMin,
        last_errors: lastRoundErrors,
        running: !!lastRound && lastRound.finished_at == null && now - lastRound.started_at < HOUR,
      },
      sessions: { mcp_live: this.ctx.mcpSessions(), admin_active: this.one('SELECT COUNT(*) FROM admin_sessions WHERE expires_at > ?', now) },
      memory_mb: { rss: Math.round(mem.rss / 1048576), heap_used: Math.round(mem.heapUsed / 1048576) },
      warnings,
    };
  }

  /** What an operator should look at now. Pull-based (the panel shows it); there are no outgoing notifications. */
  alerts(): Alert[] {
    const now = this.app.clock();
    const out: Alert[] = [];
    const open = this.one(`SELECT COUNT(*) FROM reports WHERE status = 'open'`);
    if (open) out.push({ level: 'warning', code: 'reports_open', message: `${open} open report(s) need a decision`, count: open });
    const fresh = this.one('SELECT COUNT(*) FROM reports WHERE created_at >= ?', now - DAY);
    if (fresh) out.push({ level: 'warning', code: 'reports_new_24h', message: `${fresh} new report(s) in the last 24 hours`, count: fresh });
    const calls24 = this.one('SELECT COUNT(*) FROM llm_calls WHERE created_at >= ?', now - DAY);
    const err24 = this.one(`SELECT COUNT(*) FROM llm_calls WHERE created_at >= ? AND status = 'error'`, now - DAY);
    if (err24) {
      const share = calls24 ? err24 / calls24 : 0;
      out.push({ level: share >= 0.2 ? 'critical' : 'warning', code: 'llm_errors_24h', message: `${err24} of ${calls24} AI calls failed in the last 24 hours`, count: err24 });
    }
    const st = this.status();
    if (st.rounds.last_errors) out.push({ level: 'warning', code: 'last_round_errors', message: `The last round finished with ${st.rounds.last_errors} error(s)`, count: st.rounds.last_errors });
    if (st.rounds.interval_minutes > 0 && st.rounds.last_age_minutes != null && st.rounds.last_age_minutes > st.rounds.interval_minutes * 2 + 5) {
      out.push({ level: 'critical', code: 'rounds_stalled', message: `No round for ${st.rounds.last_age_minutes} min (interval ${st.rounds.interval_minutes} min)` });
    }
    if (!st.ok) out.push({ level: 'critical', code: 'db_check_failed', message: `SQLite quick_check: ${st.db.quick_check}` });
    const pending = this.one(`SELECT COUNT(*) FROM agent_notes WHERE status = 'pending'`);
    if (pending) out.push({ level: 'info', code: 'notes_pending', message: `${pending} agent note(s) wait for the human's decision`, count: pending });
    if (st.admin.failures.recent_failures >= 5) out.push({ level: 'warning', code: 'admin_login_failures', message: `${st.admin.failures.recent_failures} failed admin logins in the last 15 minutes`, count: st.admin.failures.recent_failures });
    return out;
  }

  // ---------- tokens and sessions (no secrets) ----------

  /** Token rows with a short fingerprint instead of the hash. The plain token and the full hash are never returned. */
  tokens(opts: { user?: string; state?: string; limit?: number }) {
    const now = this.app.clock();
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.user) {
      where.push('t.user_id = ?');
      args.push(opts.user);
    }
    const limit = Math.min(1000, Math.max(1, opts.limit ?? 200));
    const rows = this.db
      .prepare(
        `SELECT substr(t.token_hash, 1, 8) AS fingerprint, t.user_id, t.created_at, t.last_used_at, t.revoked_at,
                t.expires_at, t.label, u.email, p.name
         FROM api_tokens t LEFT JOIN users u ON u.id = t.user_id LEFT JOIN profiles p ON p.user_id = t.user_id
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY t.created_at DESC LIMIT ?`,
      )
      .all(...args, limit) as Row[];
    const tokens = rows
      .map((r) => {
        const state = r.revoked_at ? 'revoked' : r.expires_at && r.expires_at <= now ? 'expired' : 'active';
        return {
          fingerprint: r.fingerprint as string,
          user_id: r.user_id,
          email: r.email,
          name: r.name,
          label: r.label ?? null,
          state,
          created_at: iso(r.created_at),
          last_used_at: iso(r.last_used_at),
          expires_at: iso(r.expires_at),
          revoked_at: iso(r.revoked_at),
          idle_days: r.last_used_at ? Math.floor((now - r.last_used_at) / DAY) : null,
        };
      })
      .filter((t) => !opts.state || t.state === opts.state);
    const totals = { active: 0, revoked: 0, expired: 0 } as Record<string, number>;
    for (const t of tokens) totals[t.state]++;
    return { has_expiry_column: true, totals, tokens };
  }

  sessions() {
    const now = this.app.clock();
    const admin = this.db.prepare('SELECT substr(token_hash, 1, 8) AS fingerprint, created_at, expires_at FROM admin_sessions ORDER BY created_at DESC LIMIT 100').all() as Row[];
    const oauth = this.db.prepare('SELECT status, COUNT(*) AS c FROM oauth_logins WHERE created_at >= ? GROUP BY status').all(now - DAY) as Row[];
    const otps = this.db
      .prepare('SELECT COUNT(*) AS sent, SUM(used_at IS NOT NULL) AS used, SUM(attempts >= 5) AS locked FROM email_otps WHERE created_at >= ?')
      .get(now - DAY) as Row;
    return {
      mcp_live_sessions: this.ctx.mcpSessions(),
      admin_sessions: admin.map((s) => ({ fingerprint: s.fingerprint, created_at: iso(s.created_at), expires_at: iso(s.expires_at), active: s.expires_at > now })),
      oauth_logins_24h: Object.fromEntries(oauth.map((r) => [r.status, n(r.c)])),
      email_codes_24h: { sent: n(otps.sent), used: n(otps.used), locked: n(otps.locked) },
    };
  }

  /** Revokes every active token of a user (the person must log in again). Audit-logged. */
  revokeUserTokens(userId: string, reason: string) {
    if (!reason?.trim()) throw new AppError('invalid_input', 'Reason is required');
    if (!this.db.prepare('SELECT 1 FROM users WHERE id = ?').get(userId)) throw new AppError('not_found', 'User not found');
    return this.admin.audited('revoke_tokens', 'user', userId, { reason: reason.trim() }, () => {
      const r = this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(this.app.clock(), userId);
      return { id: userId, revoked: r.changes };
    });
  }

  /** Revokes one token by its 8-character fingerprint. */
  revokeTokenByFingerprint(fingerprint: string, reason: string) {
    if (!/^[0-9a-f]{8}$/.test(fingerprint)) throw new AppError('invalid_input', 'Fingerprint must be 8 hex characters');
    if (!reason?.trim()) throw new AppError('invalid_input', 'Reason is required');
    const rows = this.db.prepare(`SELECT token_hash, user_id FROM api_tokens WHERE substr(token_hash, 1, 8) = ? AND revoked_at IS NULL`).all(fingerprint) as Row[];
    if (rows.length === 0) throw new AppError('not_found', 'No active token with this fingerprint');
    if (rows.length > 1) throw new AppError('ambiguous', 'More than one token matches this fingerprint');
    return this.admin.audited('revoke_token', 'user', rows[0].user_id, { fingerprint, reason: reason.trim() }, () => {
      this.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE token_hash = ?').run(this.app.clock(), rows[0].token_hash);
      return { fingerprint, user_id: rows[0].user_id, revoked: 1 };
    });
  }

  // ---------- Prometheus text ----------

  metricsText(): string {
    const o = this.admin.overview();
    const st = this.status();
    const lines: string[] = [];
    const g = (name: string, help: string, value: number | null | undefined, labels = '') => {
      if (value == null || Number.isNaN(value)) return;
      lines.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`, `${name}${labels} ${value}`);
    };
    g('larp_users_total', 'Registered users', o.users.total);
    g('larp_users_with_profile', 'Users with a profile', o.users.with_profile);
    g('larp_users_suspended', 'Suspended users', o.users.suspended);
    g('larp_rounds_total', 'Matching rounds run', o.rounds.total);
    g('larp_matches_total', 'Candidates proposed', o.matches.candidates);
    g('larp_matches_both_agents_yes', 'Both agents said yes', o.matches.both_agents_yes);
    g('larp_matches_confirmed', 'Both humans confirmed', o.matches.confirmed);
    g('larp_reports_open', 'Open reports', o.moderation.reports_open);
    g('larp_llm_calls_total', 'AI calls logged', o.llm.calls);
    g('larp_llm_errors_total', 'AI calls that failed', o.llm.errors);
    g('larp_llm_cost_usd_total', 'AI cost reported by the provider', o.llm.cost_usd);
    g('larp_mcp_sessions', 'Live MCP sessions', st.sessions.mcp_live);
    g('larp_uptime_seconds', 'Process uptime', st.uptime_s);
    g('larp_db_size_bytes', 'SQLite file size', st.db.size_bytes);
    g('larp_db_wal_bytes', 'SQLite WAL size', st.db.wal_bytes);
    g('larp_rss_megabytes', 'Resident memory', st.memory_mb.rss);
    g('larp_last_round_age_minutes', 'Minutes since the last round started', st.rounds.last_age_minutes);
    g('larp_alerts_critical', 'Critical alerts right now', this.alerts().filter((a) => a.level === 'critical').length);
    return lines.join('\n') + '\n';
  }
}

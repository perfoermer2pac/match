import type { App } from '../app.js';
import { AppError } from '../errors.js';
import { DAY, iso, parseJson } from '../util.js';
import { parseDate } from './ops.js';

type Row = Record<string, any>;

const n = (v: unknown) => Number(v ?? 0);

/** Read models and actions for the admin panel. Everything is computed from real tables. Funnel, KPIs, status, tokens and exports live in ops.ts. */
export class AdminQueries {
  constructor(private app: App) {}

  private get db() {
    return this.app.db;
  }

  private one(sql: string, ...args: unknown[]): number {
    const r = this.db.prepare(sql).get(...args) as Row | undefined;
    return n(r && Object.values(r)[0]);
  }

  overview() {
    this.app.net.expireStale();
    const statusRows = this.db.prepare('SELECT status, COUNT(*) AS c FROM matches GROUP BY status').all() as Row[];
    const byStatus = Object.fromEntries(statusRows.map((r) => [r.status, n(r.c)]));
    const fb = this.db.prepare('SELECT rating, COUNT(*) AS c FROM feedback GROUP BY rating').all() as Row[];
    const feedback = { useful: 0, not_useful: 0, no_show: 0, ...Object.fromEntries(fb.map((r) => [r.rating, n(r.c)])) };

    const candidates = this.one('SELECT COUNT(*) FROM matches');
    const bothAgents = this.one(`SELECT COUNT(*) FROM matches WHERE eval_a = 'yes' AND eval_b = 'yes'`);
    const bothHumans = this.one('SELECT COUNT(*) FROM matches WHERE confirmed_at IS NOT NULL');

    const llm = this.db
      .prepare(
        `SELECT COUNT(*) AS calls, SUM(status = 'error') AS errors, AVG(latency_ms) AS avg_latency,
                SUM(prompt_tokens) AS prompt_tokens, SUM(completion_tokens) AS completion_tokens, SUM(total_tokens) AS total_tokens,
                SUM(cost_usd) AS cost_usd, SUM(cost_usd IS NOT NULL) AS cost_known, SUM(cost_usd IS NULL) AS cost_unknown
         FROM llm_calls`,
      )
      .get() as Row;
    const models = this.db.prepare('SELECT model, COUNT(*) AS calls FROM llm_calls GROUP BY model ORDER BY calls DESC').all();

    return {
      users: {
        total: this.one('SELECT COUNT(*) FROM users'),
        with_profile: this.one('SELECT COUNT(*) FROM profiles'),
        active: this.one(
          `SELECT COUNT(*) FROM profiles p JOIN meeting_prefs m ON m.user_id = p.user_id JOIN users u ON u.id = p.user_id
           WHERE m.paused = 0 AND u.suspended_at IS NULL`,
        ),
        paused: this.one('SELECT COUNT(*) FROM meeting_prefs WHERE paused = 1'),
        suspended: this.one('SELECT COUNT(*) FROM users WHERE suspended_at IS NOT NULL'),
        with_contacts: this.one('SELECT COUNT(*) FROM contacts'),
        auto_approve: this.one('SELECT COUNT(*) FROM meeting_prefs WHERE auto_approve = 1'),
      },
      profiles: {
        approved: this.one('SELECT COUNT(*) FROM profiles WHERE human_approved_at IS NOT NULL'),
        drafts_waiting: this.one(`SELECT COUNT(DISTINCT user_id) FROM profile_snapshots WHERE status = 'draft'`),
        flagged: this.one('SELECT COUNT(DISTINCT user_id) FROM profile_snapshots WHERE flags IS NOT NULL'),
        approved_via: Object.fromEntries((this.db.prepare('SELECT approved_via AS v, COUNT(*) AS c FROM profiles WHERE human_approved_at IS NOT NULL GROUP BY approved_via').all() as Row[]).map((r) => [r.v ?? 'unknown', n(r.c)])),
      },
      notes: {
        pending: this.one(`SELECT COUNT(*) FROM agent_notes WHERE status = 'pending'`),
        approved: this.one(`SELECT COUNT(*) FROM agent_notes WHERE status = 'approved'`),
      },
      rounds: { total: this.one('SELECT COUNT(*) FROM rounds'), last_at: iso(this.one('SELECT MAX(started_at) FROM rounds') || null) },
      matches: {
        candidates,
        by_status: byStatus,
        both_agents_yes: bothAgents,
        confirmed: bothHumans,
        contacts_opened: this.one('SELECT COUNT(*) FROM matches WHERE contacts_opened_a IS NOT NULL OR contacts_opened_b IS NOT NULL'),
        decisions: {
          by_human: this.one(`SELECT SUM(eval_by_a = 'human') + SUM(eval_by_b = 'human') FROM matches`),
          by_agent: this.one(`SELECT SUM(eval_by_a = 'agent') + SUM(eval_by_b = 'agent') FROM matches`),
        },
      },
      feedback,
      moderation: {
        reports_open: this.one(`SELECT COUNT(*) FROM reports WHERE status = 'open'`),
        reports_total: this.one('SELECT COUNT(*) FROM reports'),
        blocks: this.one('SELECT COUNT(*) FROM blocks'),
      },
      llm: {
        provider: this.app.llm.name,
        is_mock: this.app.llm.isMock,
        calls: n(llm.calls),
        errors: n(llm.errors),
        avg_latency_ms: llm.avg_latency == null ? null : Math.round(llm.avg_latency),
        prompt_tokens: llm.prompt_tokens == null ? null : n(llm.prompt_tokens),
        completion_tokens: llm.completion_tokens == null ? null : n(llm.completion_tokens),
        total_tokens: llm.total_tokens == null ? null : n(llm.total_tokens),
        cost_usd: llm.cost_usd == null ? null : n(llm.cost_usd),
        calls_with_cost: n(llm.cost_known),
        calls_without_cost: n(llm.cost_unknown),
        models,
      },
    };
  }

  timeseries(days = 30) {
    const d = Math.min(365, Math.max(1, Math.floor(days)));
    const end = this.app.clock();
    const start = end - (d - 1) * DAY;
    const labels: string[] = [];
    for (let t = start; labels.length < d; t += DAY) labels.push(new Date(t).toISOString().slice(0, 10));
    const since = Date.parse(`${labels[0]}T00:00:00Z`);
    const series = (sql: string): number[] => {
      const rows = this.db.prepare(sql).all(since) as Row[];
      const map = new Map(rows.map((r) => [r.d, n(r.v)]));
      return labels.map((l) => map.get(l) ?? 0);
    };
    const day = (col: string) => `date(${col} / 1000, 'unixepoch')`;
    return {
      labels,
      users: series(`SELECT ${day('created_at')} AS d, COUNT(*) AS v FROM users WHERE created_at >= ? GROUP BY d`),
      candidates: series(`SELECT ${day('created_at')} AS d, COUNT(*) AS v FROM matches WHERE created_at >= ? GROUP BY d`),
      mutual: series(`SELECT ${day('mutual_at')} AS d, COUNT(*) AS v FROM matches WHERE mutual_at >= ? GROUP BY d`),
      confirmed: series(`SELECT ${day('confirmed_at')} AS d, COUNT(*) AS v FROM matches WHERE confirmed_at >= ? GROUP BY d`),
      rounds: series(`SELECT ${day('started_at')} AS d, COUNT(*) AS v FROM rounds WHERE started_at >= ? GROUP BY d`),
      llm_calls: series(`SELECT ${day('created_at')} AS d, COUNT(*) AS v FROM llm_calls WHERE created_at >= ? GROUP BY d`),
      llm_cost_usd: series(`SELECT ${day('created_at')} AS d, SUM(cost_usd) AS v FROM llm_calls WHERE created_at >= ? GROUP BY d`),
    };
  }

  users(opts: { q?: string; status?: string; limit?: number; offset?: number; from?: string; to?: string; min_rep?: number; max_rep?: number; provider?: string }) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.q) {
      const like = `%${opts.q.toLowerCase()}%`;
      where.push(`(lower(u.id) LIKE ? OR lower(COALESCE(u.email,'')) LIKE ? OR lower(COALESCE(p.name,'')) LIKE ? OR lower(COALESCE(p.role,'')) LIKE ? OR lower(COALESCE(p.company,'')) LIKE ?)`);
      args.push(like, like, like, like, like);
    }
    const s = opts.status;
    if (s === 'active') where.push('p.user_id IS NOT NULL AND COALESCE(m.paused, 0) = 0 AND u.suspended_at IS NULL');
    else if (s === 'paused') where.push('m.paused = 1');
    else if (s === 'suspended') where.push('u.suspended_at IS NOT NULL');
    else if (s === 'no_profile') where.push('p.user_id IS NULL');
    else if (s === 'auto_approve') where.push('m.auto_approve = 1');
    else if (s === 'draft_waiting') where.push(`EXISTS (SELECT 1 FROM profile_snapshots d WHERE d.user_id = u.id AND d.status = 'draft')`);
    else if (s === 'not_approved') where.push(`EXISTS (SELECT 1 FROM profile_snapshots d WHERE d.user_id = u.id) AND p.human_approved_at IS NULL`);
    else if (s === 'flagged') where.push(`EXISTS (SELECT 1 FROM profile_snapshots f WHERE f.user_id = u.id AND f.flags IS NOT NULL)`);
    else if (s === 'deleted') where.push('u.deleted_at IS NOT NULL');
    const from = parseDate(opts.from);
    const to = parseDate(opts.to, true);
    if (from != null) {
      where.push('u.created_at >= ?');
      args.push(from);
    }
    if (to != null) {
      where.push('u.created_at <= ?');
      args.push(to);
    }
    if (opts.min_rep != null && !Number.isNaN(opts.min_rep)) {
      where.push('u.reputation >= ?');
      args.push(opts.min_rep);
    }
    if (opts.max_rep != null && !Number.isNaN(opts.max_rep)) {
      where.push('u.reputation <= ?');
      args.push(opts.max_rep);
    }
    if (opts.provider) {
      where.push('EXISTS (SELECT 1 FROM identities i WHERE i.user_id = u.id AND i.provider = ?)');
      args.push(opts.provider);
    }
    const sqlWhere = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(5000, Math.max(1, opts.limit ?? 100));
    const offset = Math.max(0, opts.offset ?? 0);
    const base = `FROM users u LEFT JOIN profiles p ON p.user_id = u.id LEFT JOIN meeting_prefs m ON m.user_id = u.id ${sqlWhere}`;
    const total = this.one(`SELECT COUNT(*) ${base}`, ...args);
    const rows = this.db
      .prepare(
        `SELECT u.id, u.email, u.created_at, u.reputation, u.suspended_at, u.deleted_at, p.name, p.role, p.company,
                p.approval_version, p.human_approved_at, p.approved_via,
                (SELECT COUNT(*) FROM profile_snapshots d WHERE d.user_id = u.id AND d.status = 'draft') AS drafts,
                (SELECT COUNT(*) FROM profile_snapshots f WHERE f.user_id = u.id AND f.flags IS NOT NULL) AS flagged,
                m.frequency, m.paused, m.auto_approve, m.min_relevance,
                (SELECT COUNT(*) FROM agent_notes n WHERE n.user_id = u.id AND n.status = 'pending') AS notes_pending,
                (SELECT COUNT(*) FROM matches x WHERE x.user_a = u.id OR x.user_b = u.id) AS matches,
                (SELECT group_concat(provider) FROM identities i WHERE i.user_id = u.id) AS providers
         ${base} ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...args, limit, offset) as Row[];
    return {
      total,
      users: rows.map((r) => ({
        id: r.id,
        email: r.email,
        name: r.name ?? null,
        role: r.role ?? null,
        company: r.company ?? null,
        created_at: iso(r.created_at),
        reputation: r.reputation,
        suspended: !!r.suspended_at,
        deleted: !!r.deleted_at,
        has_profile: r.name != null,
        approval: { version: r.approval_version ?? null, human_approved_at: iso(r.human_approved_at), approved_via: r.approved_via ?? null, draft_waiting: n(r.drafts) > 0, flagged: n(r.flagged) > 0 },
        frequency: r.frequency ?? null,
        paused: !!r.paused,
        auto_approve: !!r.auto_approve,
        min_relevance: r.min_relevance ?? null,
        notes_pending: n(r.notes_pending),
        matches: n(r.matches),
        providers: r.providers ? String(r.providers).split(',') : [],
      })),
    };
  }

  user(id: string) {
    const u = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
    if (!u) throw new AppError('not_found', 'User not found');
    const net = this.app.net;
    return {
      id: u.id,
      email: u.email,
      created_at: iso(u.created_at),
      reputation: u.reputation,
      suspended_at: iso(u.suspended_at),
      suspended_reason: u.suspended_reason,
      identities: this.db.prepare('SELECT provider, handle, created_at FROM identities WHERE user_id = ?').all(id).map((r: any) => ({ ...r, created_at: iso(r.created_at) })),
      deleted_at: iso(u.deleted_at),
      profile: net.getProfile(id),
      approval: this.approvalOf(id),
      call_summaries: this.callCountersOf(id),
      contacts_shared: Object.keys(net.getContactsOf(id)),
      prefs: this.db.prepare('SELECT * FROM meeting_prefs WHERE user_id = ?').get(id) ? net.getPrefs(id) : null,
      notes: this.db
        .prepare('SELECT id, text, word_count, status, created_at, decided_at FROM agent_notes WHERE user_id = ? ORDER BY created_at DESC')
        .all(id)
        .map((r: any) => ({ ...r, created_at: iso(r.created_at), decided_at: iso(r.decided_at) })),
      matches: this.matches({ user: id, limit: 200 }).matches,
      reports_against: this.reports('all').reports.filter((r) => r.target_id === id),
      reports_by: this.reports('all').reports.filter((r) => r.reporter_id === id),
    };
  }

  /** Profile approval state: the live version and every snapshot with its soft flags (field names and flag codes, no profile text). */
  approvalOf(id: string) {
    const live = this.db.prepare('SELECT approval_version, human_approved_at, approved_via FROM profiles WHERE user_id = ?').get(id) as Row | undefined;
    const snaps = this.db
      .prepare('SELECT version, status, flags, created_at, decided_at, decided_via FROM profile_snapshots WHERE user_id = ? ORDER BY version DESC LIMIT 20')
      .all(id) as Row[];
    return {
      live: live && live.human_approved_at != null ? { version: live.approval_version, human_approved_at: iso(live.human_approved_at), approved_via: live.approved_via } : null,
      snapshots: snaps.map((r) => ({
        version: r.version,
        status: r.status,
        created_at: iso(r.created_at),
        decided_at: iso(r.decided_at),
        decided_via: r.decided_via ?? null,
        flags: parseJson<Record<string, string[]> | null>(r.flags, null),
      })),
    };
  }

  /** Call summaries: only counters. The text of summaries and transcripts never goes to the panel (privacy of the two participants). */
  callCountersOf(id: string) {
    const rows = this.db
      .prepare(
        `SELECT j.status, COUNT(*) AS c FROM call_jobs j JOIN matches m ON m.id = j.match_id WHERE m.user_a = ? OR m.user_b = ? GROUP BY j.status`,
      )
      .all(id, id) as Row[];
    return { jobs_by_status: Object.fromEntries(rows.map((r) => [r.status, n(r.c)])) };
  }

  /** Soft moderation flags of profile drafts, newest first. View only: field names and flag codes, no text, no contacts. */
  flaggedProfiles(limit = 200) {
    const rows = this.db
      .prepare(
        `SELECT f.user_id, f.version, f.status, f.flags, f.created_at, f.decided_at, u.email, p.name
         FROM profile_snapshots f LEFT JOIN users u ON u.id = f.user_id LEFT JOIN profiles p ON p.user_id = f.user_id
         WHERE f.flags IS NOT NULL ORDER BY f.created_at DESC LIMIT ?`,
      )
      .all(Math.min(1000, Math.max(1, limit))) as Row[];
    return {
      flagged: rows.map((r) => ({
        user_id: r.user_id,
        name: r.name ?? null,
        email: r.email ?? null,
        version: r.version,
        status: r.status,
        created_at: iso(r.created_at),
        decided_at: iso(r.decided_at),
        flags: parseJson<Record<string, string[]>>(r.flags, {}),
      })),
    };
  }

  matches(opts: { status?: string; min_score?: number; max_score?: number; user?: string; limit?: number; from?: string; to?: string; round?: string }) {
    this.app.net.expireStale();
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.status) {
      where.push('x.status = ?');
      args.push(opts.status);
    }
    if (opts.min_score != null && !Number.isNaN(opts.min_score)) {
      where.push('x.ai_score >= ?');
      args.push(opts.min_score);
    }
    if (opts.max_score != null && !Number.isNaN(opts.max_score)) {
      where.push('x.ai_score <= ?');
      args.push(opts.max_score);
    }
    if (opts.user) {
      where.push('(x.user_a = ? OR x.user_b = ?)');
      args.push(opts.user, opts.user);
    }
    const from = parseDate(opts.from);
    const to = parseDate(opts.to, true);
    if (from != null) {
      where.push('x.created_at >= ?');
      args.push(from);
    }
    if (to != null) {
      where.push('x.created_at <= ?');
      args.push(to);
    }
    if (opts.round) {
      where.push('x.round_id = ?');
      args.push(opts.round);
    }
    const limit = Math.min(10000, Math.max(1, opts.limit ?? 200));
    const rows = this.db
      .prepare(
        `SELECT x.*, pa.name AS name_a, pa.role AS role_a, pb.name AS name_b, pb.role AS role_b
         FROM matches x LEFT JOIN profiles pa ON pa.user_id = x.user_a LEFT JOIN profiles pb ON pb.user_id = x.user_b
         ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY x.created_at DESC LIMIT ?`,
      )
      .all(...args, limit) as Row[];
    return {
      matches: rows.map((r) => ({
        id: r.id,
        round_id: r.round_id,
        status: r.status,
        ai_score: r.ai_score,
        ai_provider: r.ai_provider,
        summary: r.ai_summary,
        a: { id: r.user_a, name: r.name_a, role: r.role_a, gets: r.gets_a, agent: r.eval_a, agent_by: r.eval_by_a, reason: r.reason_a, human: r.confirm_a, human_by: r.confirm_by_a, contacts_opened_at: iso(r.contacts_opened_a) },
        b: { id: r.user_b, name: r.name_b, role: r.role_b, gets: r.gets_b, agent: r.eval_b, agent_by: r.eval_by_b, reason: r.reason_b, human: r.confirm_b, human_by: r.confirm_by_b, contacts_opened_at: iso(r.contacts_opened_b) },
        created_at: iso(r.created_at),
        mutual_at: iso(r.mutual_at),
        confirmed_at: iso(r.confirmed_at),
        expires_at: iso(r.expires_at),
      })),
    };
  }

  rounds(limit = 100, opts: { errors_only?: boolean } = {}) {
    const rows = this.db.prepare('SELECT * FROM rounds ORDER BY started_at DESC LIMIT ?').all(Math.min(10000, limit)) as Row[];
    return {
      rounds: rows.map((r) => {
        const s = parseJson<Row>(r.stats, {});
        return {
          id: r.id,
          started_at: iso(r.started_at),
          finished_at: iso(r.finished_at),
          duration_ms: r.finished_at ? r.finished_at - r.started_at : null,
          provider: s.provider ?? null,
          eligible: s.eligible ?? null,
          pool: s.pool ?? null,
          cached_pairs: s.cached_pairs ?? null,
          shortlist_calls: s.shortlist_calls ?? null,
          scored_pairs: s.scored_pairs ?? null,
          matches_created: s.matches_created ?? null,
          below_threshold: s.below_threshold ?? null,
          errors: s.errors ?? [],
        };
      }).filter((r) => !opts.errors_only || r.errors.length > 0),
    };
  }

  reports(status: string = 'open') {
    const where = status === 'all' ? '' : 'WHERE r.status = ?';
    const rows = this.db
      .prepare(
        `SELECT r.*, pr.name AS reporter_name, pt.name AS target_name, u.reputation AS target_reputation, u.suspended_at AS target_suspended
         FROM reports r LEFT JOIN profiles pr ON pr.user_id = r.reporter_id LEFT JOIN profiles pt ON pt.user_id = r.target_id
         LEFT JOIN users u ON u.id = r.target_id ${where} ORDER BY r.created_at DESC`,
      )
      .all(...(status === 'all' ? [] : [status])) as Row[];
    const blocks = this.db
      .prepare(
        `SELECT b.*, p1.name AS blocker_name, p2.name AS blocked_name FROM blocks b
         LEFT JOIN profiles p1 ON p1.user_id = b.blocker_id LEFT JOIN profiles p2 ON p2.user_id = b.blocked_id ORDER BY b.created_at DESC`,
      )
      .all() as Row[];
    return {
      reports: rows.map((r) => ({
        id: r.id,
        status: r.status,
        reason: r.reason,
        match_id: r.match_id,
        reporter_id: r.reporter_id,
        reporter_name: r.reporter_name,
        target_id: r.target_id,
        target_name: r.target_name,
        target_reputation: r.target_reputation,
        target_suspended: !!r.target_suspended,
        created_at: iso(r.created_at),
        resolved_at: iso(r.resolved_at),
        resolution: r.resolution,
      })),
      blocks: blocks.map((b) => ({ ...b, created_at: iso(b.created_at) })),
    };
  }

  llmCalls(limit = 200, opts: { status?: string; kind?: string; model?: string; from?: string; to?: string } = {}) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.status) {
      where.push('status = ?');
      args.push(opts.status);
    }
    if (opts.kind) {
      where.push('kind = ?');
      args.push(opts.kind);
    }
    if (opts.model) {
      where.push('model = ?');
      args.push(opts.model);
    }
    const from = parseDate(opts.from);
    const to = parseDate(opts.to, true);
    if (from != null) {
      where.push('created_at >= ?');
      args.push(from);
    }
    if (to != null) {
      where.push('created_at <= ?');
      args.push(to);
    }
    const rows = this.db
      .prepare(`SELECT * FROM llm_calls ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...args, Math.min(20000, limit)) as Row[];
    return { calls: rows.map((r) => ({ ...r, created_at: iso(r.created_at) })) };
  }

  audit(limit = 200, opts: { action?: string; target?: string; from?: string; to?: string } = {}) {
    const where: string[] = [];
    const args: unknown[] = [];
    if (opts.action) {
      where.push('action = ?');
      args.push(opts.action);
    }
    if (opts.target) {
      where.push('target_id = ?');
      args.push(opts.target);
    }
    const from = parseDate(opts.from);
    const to = parseDate(opts.to, true);
    if (from != null) {
      where.push('created_at >= ?');
      args.push(from);
    }
    if (to != null) {
      where.push('created_at <= ?');
      args.push(to);
    }
    const rows = this.db
      .prepare(`SELECT * FROM admin_audit ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`)
      .all(...args, Math.min(20000, limit)) as Row[];
    return { entries: rows.map((r) => ({ ...r, details: parseJson(r.details, null), created_at: iso(r.created_at) })) };
  }

  // ---------- actions (each one audit-logged in the same transaction) ----------

  audited<T>(action: string, targetType: string, targetId: string, details: unknown, fn: () => T): T {
    return this.db.transaction(() => {
      const out = fn();
      this.db
        .prepare('INSERT INTO admin_audit (created_at, action, target_type, target_id, details) VALUES (?, ?, ?, ?, ?)')
        .run(this.app.clock(), action, targetType, targetId, JSON.stringify(details ?? null));
      return out;
    })();
  }

  private requireUser(id: string): Row {
    const u = this.db.prepare('SELECT * FROM users WHERE id = ?').get(id) as Row | undefined;
    if (!u) throw new AppError('not_found', 'User not found');
    return u;
  }

  suspend(id: string, reason: string) {
    this.requireUser(id);
    if (!reason?.trim()) throw new AppError('invalid_input', 'Reason is required');
    return this.audited('suspend_user', 'user', id, { reason }, () => {
      this.db.prepare('UPDATE users SET suspended_at = ?, suspended_reason = ? WHERE id = ?').run(this.app.clock(), reason.trim(), id);
      return { id, suspended: true };
    });
  }

  unsuspend(id: string, reason?: string) {
    this.requireUser(id);
    return this.audited('unsuspend_user', 'user', id, { reason: reason ?? null }, () => {
      this.db.prepare('UPDATE users SET suspended_at = NULL, suspended_reason = NULL WHERE id = ?').run(id);
      return { id, suspended: false };
    });
  }

  setReputation(id: string, value: number, reason: string) {
    const u = this.requireUser(id);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1.5) {
      throw new AppError('invalid_input', 'Reputation must be a number from 0 to 1.5');
    }
    if (!reason?.trim()) throw new AppError('invalid_input', 'Reason is required');
    return this.audited('set_reputation', 'user', id, { from: u.reputation, to: value, reason }, () => {
      this.db.prepare('UPDATE users SET reputation = ? WHERE id = ?').run(value, id);
      return { id, reputation: value };
    });
  }

  dismissReport(id: string, note: string) {
    const r = this.db.prepare('SELECT * FROM reports WHERE id = ?').get(id) as Row | undefined;
    if (!r) throw new AppError('not_found', 'Report not found');
    if (r.status !== 'open') throw new AppError('not_open', 'Report is already resolved');
    return this.audited('dismiss_report', 'report', id, { note: note ?? null, target_id: r.target_id }, () => {
      this.db.prepare(`UPDATE reports SET status = 'dismissed', resolved_at = ?, resolution = ? WHERE id = ?`).run(this.app.clock(), note || 'dismissed', id);
      return { id, status: 'dismissed' };
    });
  }
}

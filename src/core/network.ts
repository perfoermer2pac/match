import type { Config } from '../config.js';
import type { DB } from '../db.js';
import { AppError } from '../errors.js';
import type { PersonCard } from '../llm/types.js';
import { countWords, DAY, iso, newId, parseJson, type Clock } from '../util.js';
import {
  contactsSchema,
  meetingPrefsSchema,
  profileSchema,
  type ContactsInput,
  type Frequency,
  type MeetingPrefsInput,
  type ProfileInput,
} from './schemas.js';

export const NOTE_MIN_WORDS = 30;
export const NOTE_MAX_WORDS = 70;

/** Reputation deltas applied to the OTHER person. */
const REPUTATION_DELTA = { useful: 0.05, not_useful: -0.05, no_show: -0.15, report: -0.2 } as const;
const REPUTATION_MIN = 0;
const REPUTATION_MAX = 1.5;

export type DecidedBy = 'human' | 'agent';

export interface MeetingPrefs {
  frequency: Frequency;
  max_intros: number;
  min_relevance: number;
  auto_approve: boolean;
  paused: boolean;
  last_round_at: number | null;
}

interface MatchRow {
  id: string;
  round_id: string;
  user_a: string;
  user_b: string;
  ai_score: number;
  ai_summary: string;
  gets_a: string;
  gets_b: string;
  status: string;
  eval_a: string | null;
  eval_b: string | null;
  confirm_a: string | null;
  confirm_b: string | null;
  created_at: number;
  mutual_at: number | null;
  confirmed_at: number | null;
  expires_at: number;
}

/** Everything about people, their settings and the lifecycle of a match. */
export class Network {
  constructor(
    readonly db: DB,
    readonly config: Config,
    readonly clock: Clock,
  ) {}

  // ---------- suspension (admin) ----------

  assertActive(userId: string): void {
    const r = this.db.prepare('SELECT suspended_at FROM users WHERE id = ?').get(userId) as { suspended_at: number | null } | undefined;
    if (!r) throw new AppError('unauthorized', 'Unknown account.');
    if (r.suspended_at) throw new AppError('suspended', 'This account is suspended by the Agent Net team.');
  }

  // ---------- rate limits ----------

  hit(userId: string, bucket: string): void {
    const limit = this.config.rateLimits[bucket];
    if (!limit) return;
    const day = new Date(this.clock()).toISOString().slice(0, 10);
    const row = this.db
      .prepare('SELECT count FROM rate_counters WHERE user_id = ? AND day = ? AND bucket = ?')
      .get(userId, day, bucket) as { count: number } | undefined;
    if ((row?.count ?? 0) >= limit) {
      throw new AppError('rate_limited', `Daily limit for ${bucket} reached (${limit}/day). Try again tomorrow (UTC).`);
    }
    this.db
      .prepare(
        `INSERT INTO rate_counters (user_id, day, bucket, count) VALUES (?, ?, ?, 1)
         ON CONFLICT (user_id, day, bucket) DO UPDATE SET count = count + 1`,
      )
      .run(userId, day, bucket);
  }

  // ---------- profile ----------

  setProfile(userId: string, input: unknown) {
    const p = profileSchema.parse(input);
    const now = this.clock();
    this.db
      .prepare(
        `INSERT INTO profiles (user_id, name, role, company, offers, seeks, topics, language, timezone, social_links, past_jobs, exclusions, updated_at)
         VALUES (@user_id, @name, @role, @company, @offers, @seeks, @topics, @language, @timezone, @social_links, @past_jobs, @exclusions, @updated_at)
         ON CONFLICT (user_id) DO UPDATE SET name=@name, role=@role, company=@company, offers=@offers, seeks=@seeks, topics=@topics,
           language=@language, timezone=@timezone, social_links=@social_links, past_jobs=@past_jobs, exclusions=@exclusions, updated_at=@updated_at`,
      )
      .run({
        user_id: userId,
        name: p.name,
        role: p.role,
        company: p.company || null,
        offers: JSON.stringify(p.offers),
        seeks: JSON.stringify(p.seeks),
        topics: JSON.stringify(p.topics),
        language: p.language,
        timezone: p.timezone,
        social_links: JSON.stringify(p.social_links),
        past_jobs: JSON.stringify(p.past_jobs),
        exclusions: JSON.stringify(p.exclusions),
        updated_at: now,
      });
    this.ensurePrefs(userId);
    return this.getProfile(userId);
  }

  getProfile(
    userId: string,
  ): (ProfileInput & { agent_note: string | null; agent_note_pending: string | null; updated_at: string | null }) | null {
    const r = this.db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(userId) as any;
    if (!r) return null;
    return {
      name: r.name,
      role: r.role,
      company: r.company ?? undefined,
      offers: parseJson(r.offers, []),
      seeks: parseJson(r.seeks, []),
      agent_note: this.approvedNote(userId)?.text ?? null,
      agent_note_pending: this.getNotes(userId).pending?.text ?? null,
      topics: parseJson(r.topics, []),
      language: r.language,
      timezone: r.timezone,
      social_links: parseJson(r.social_links, []),
      past_jobs: parseJson(r.past_jobs, []),
      exclusions: parseJson(r.exclusions, []),
      updated_at: iso(r.updated_at),
    };
  }

  /** Full profile minus contacts: input for the AI matcher. Only the approved agent note is included. */
  card(userId: string): PersonCard | null {
    const p = this.getProfile(userId);
    if (!p) return null;
    return {
      id: userId,
      name: p.name,
      role: p.role,
      company: p.company ?? null,
      offers: p.offers,
      seeks: p.seeks,
      agent_note: p.agent_note,
      topics: p.topics,
      language: p.language,
      timezone: p.timezone,
      past_jobs: p.past_jobs,
      social_links: p.social_links,
      exclusions: p.exclusions,
    };
  }

  setContacts(userId: string, input: unknown) {
    const c = contactsSchema.parse(input);
    const clean = Object.fromEntries(Object.entries(c).filter(([, v]) => v)) as ContactsInput;
    this.db
      .prepare(
        `INSERT INTO contacts (user_id, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(userId, JSON.stringify(clean), this.clock());
    return { shared_contacts: clean };
  }

  getContactsOf(userId: string): ContactsInput {
    const r = this.db.prepare('SELECT data FROM contacts WHERE user_id = ?').get(userId) as { data: string } | undefined;
    return parseJson(r?.data, {});
  }

  // ---------- meeting prefs ----------

  ensurePrefs(userId: string): void {
    this.db.prepare('INSERT OR IGNORE INTO meeting_prefs (user_id, updated_at) VALUES (?, ?)').run(userId, this.clock());
  }

  getPrefs(userId: string): MeetingPrefs {
    this.ensurePrefs(userId);
    const r = this.db.prepare('SELECT * FROM meeting_prefs WHERE user_id = ?').get(userId) as any;
    return {
      frequency: r.frequency,
      max_intros: r.max_intros,
      min_relevance: r.min_relevance,
      auto_approve: !!r.auto_approve,
      paused: !!r.paused,
      last_round_at: r.last_round_at,
    };
  }

  setPrefs(userId: string, input: unknown): MeetingPrefs {
    const p: MeetingPrefsInput = meetingPrefsSchema.parse(input);
    const cur = this.getPrefs(userId);
    const next = {
      frequency: p.frequency ?? cur.frequency,
      max_intros: p.max_intros ?? cur.max_intros,
      min_relevance: p.min_relevance ?? cur.min_relevance,
      auto_approve: p.auto_approve ?? cur.auto_approve,
      paused: p.paused ?? cur.paused,
    };
    this.db
      .prepare(
        `UPDATE meeting_prefs SET frequency = ?, max_intros = ?, min_relevance = ?, auto_approve = ?, paused = ?, updated_at = ? WHERE user_id = ?`,
      )
      .run(next.frequency, next.max_intros, next.min_relevance, next.auto_approve ? 1 : 0, next.paused ? 1 : 0, this.clock(), userId);
    return this.getPrefs(userId);
  }

  /** Threshold actually applied: only_strong never goes below the strong threshold. */
  effectiveThreshold(userId: string): number {
    const p = this.getPrefs(userId);
    return p.frequency === 'only_strong' ? Math.max(p.min_relevance, this.config.matching.strongThreshold) : p.min_relevance;
  }

  // ---------- agent notes ----------

  proposeNote(userId: string, text: string) {
    this.hit(userId, 'propose_agent_note');
    const clean = text.trim().replace(/\s+/g, ' ');
    const words = countWords(clean);
    if (words < NOTE_MIN_WORDS || words > NOTE_MAX_WORDS) {
      throw new AppError('note_word_count', `Agent note must be ${NOTE_MIN_WORDS}-${NOTE_MAX_WORDS} words, got ${words}.`);
    }
    const now = this.clock();
    const id = newId('note');
    this.db.transaction(() => {
      this.db.prepare(`UPDATE agent_notes SET status = 'superseded', decided_at = ? WHERE user_id = ? AND status = 'pending'`).run(now, userId);
      this.db
        .prepare(`INSERT INTO agent_notes (id, user_id, text, word_count, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`)
        .run(id, userId, clean, words, now);
    })();
    return { note_id: id, status: 'pending', word_count: words, text: clean, next: 'Show this text to your human and call approve_agent_note with their decision.' };
  }

  approvedNote(userId: string) {
    return this.db
      .prepare(`SELECT id, text, word_count, decided_at FROM agent_notes WHERE user_id = ? AND status = 'approved' ORDER BY decided_at DESC LIMIT 1`)
      .get(userId) as { id: string; text: string; word_count: number; decided_at: number } | undefined;
  }

  getNotes(userId: string) {
    const pending = this.db
      .prepare(`SELECT id, text, word_count, created_at FROM agent_notes WHERE user_id = ? AND status = 'pending' ORDER BY created_at DESC LIMIT 1`)
      .get(userId) as any;
    const approved = this.approvedNote(userId);
    return {
      approved: approved ? { note_id: approved.id, text: approved.text, word_count: approved.word_count, approved_at: iso(approved.decided_at) } : null,
      pending: pending ? { note_id: pending.id, text: pending.text, word_count: pending.word_count, created_at: iso(pending.created_at) } : null,
    };
  }

  decideNote(userId: string, noteId: string, approve: boolean) {
    const note = this.db.prepare('SELECT * FROM agent_notes WHERE id = ? AND user_id = ?').get(noteId, userId) as any;
    if (!note) throw new AppError('not_found', 'Note not found.');
    if (note.status !== 'pending') throw new AppError('not_pending', `Note is ${note.status}, not pending.`);
    const now = this.clock();
    this.db.transaction(() => {
      if (approve) {
        this.db.prepare(`UPDATE agent_notes SET status = 'replaced' WHERE user_id = ? AND status = 'approved'`).run(userId);
      }
      this.db.prepare('UPDATE agent_notes SET status = ?, decided_at = ? WHERE id = ?').run(approve ? 'approved' : 'rejected', now, noteId);
    })();
    return { note_id: noteId, status: approve ? 'approved' : 'rejected', visible_to_others: approve };
  }

  // ---------- reputation, blocks ----------

  reputation(userId: string): number {
    const r = this.db.prepare('SELECT reputation FROM users WHERE id = ?').get(userId) as { reputation: number } | undefined;
    return r?.reputation ?? 1;
  }

  private bumpReputation(userId: string, delta: number): void {
    this.db
      .prepare('UPDATE users SET reputation = MIN(?, MAX(?, reputation + ?)) WHERE id = ?')
      .run(REPUTATION_MAX, REPUTATION_MIN, delta, userId);
  }

  isBlockedEitherWay(a: string, b: string): boolean {
    return !!this.db
      .prepare('SELECT 1 FROM blocks WHERE (blocker_id = ? AND blocked_id = ?) OR (blocker_id = ? AND blocked_id = ?)')
      .get(a, b, b, a);
  }

  // ---------- matches ----------

  expireStale(): number {
    return this.db
      .prepare(`UPDATE matches SET status = 'expired' WHERE status IN ('proposed', 'mutual') AND expires_at <= ?`)
      .run(this.clock()).changes;
  }

  createMatch(roundId: string, a: string, b: string, s: { score: number; summary: string; a_gets: string; b_gets: string }, provider: string) {
    const id = newId('m');
    const now = this.clock();
    this.db
      .prepare(
        `INSERT INTO matches (id, round_id, user_a, user_b, ai_score, ai_summary, gets_a, gets_b, ai_provider, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
      )
      .run(id, roundId, a, b, s.score, s.summary, s.a_gets, s.b_gets, provider, now, now + this.config.matching.expiryHours * 3600_000);
    return id;
  }

  private match(userId: string, matchId: string): { m: MatchRow; side: 'a' | 'b'; other: string } {
    this.expireStale();
    const m = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId) as MatchRow | undefined;
    if (!m || (m.user_a !== userId && m.user_b !== userId)) throw new AppError('not_found', 'Match not found.');
    const side = m.user_a === userId ? 'a' : 'b';
    return { m, side, other: side === 'a' ? m.user_b : m.user_a };
  }

  private passesThresholds(m: MatchRow): boolean {
    return m.ai_score >= this.effectiveThreshold(m.user_a) && m.ai_score >= this.effectiveThreshold(m.user_b);
  }

  private view(m: MatchRow, side: 'a' | 'b') {
    const other = side === 'a' ? m.user_b : m.user_a;
    const c = this.card(other);
    const youGet = side === 'a' ? m.gets_a : m.gets_b;
    const theyGet = side === 'a' ? m.gets_b : m.gets_a;
    return {
      match_id: m.id,
      relevance: m.ai_score,
      why: m.ai_summary,
      you_get: youGet,
      they_get: theyGet,
      expires_at: iso(m.expires_at),
      // Anonymous card: no name, social links or contacts until both people confirm.
      candidate: c && {
        role: c.role,
        company: c.company,
        offers: c.offers,
        seeks: c.seeks,
        agent_note: c.agent_note,
        topics: c.topics,
        past_jobs: c.past_jobs,
        language: c.language,
        timezone: c.timezone,
      },
    };
  }

  /** Proposed matches the agent has not evaluated yet. Anonymized, no contacts. */
  getCandidates(userId: string) {
    this.hit(userId, 'get_candidates');
    this.expireStale();
    const rows = this.db
      .prepare(
        `SELECT * FROM matches WHERE status = 'proposed' AND
          ((user_a = ? AND eval_a IS NULL) OR (user_b = ? AND eval_b IS NULL))
         ORDER BY ai_score DESC`,
      )
      .all(userId, userId) as MatchRow[];
    return rows.filter((m) => this.passesThresholds(m)).map((m) => this.view(m, m.user_a === userId ? 'a' : 'b'));
  }

  /** Without auto_approve the agent may only pass on its human's own decision. */
  private checkDecider(userId: string, decidedBy: DecidedBy): void {
    if (decidedBy === 'agent' && !this.getPrefs(userId).auto_approve) {
      throw new AppError(
        'auto_approve_off',
        'auto_approve is off for this person: ask your human and send decided_by="human". The person can turn auto_approve on in set_meeting_prefs.',
      );
    }
  }

  evaluate(userId: string, matchId: string, decision: 'yes' | 'no', reason: string, decidedBy: DecidedBy = 'human') {
    this.checkDecider(userId, decidedBy);
    this.hit(userId, 'evaluate');
    const { m, side } = this.match(userId, matchId);
    if (m.status !== 'proposed') throw new AppError('not_open', 'This candidate is no longer open.');
    if ((side === 'a' ? m.eval_a : m.eval_b) !== null) throw new AppError('already_evaluated', 'You already evaluated this candidate.');
    const now = this.clock();
    const col = side === 'a' ? 'a' : 'b';
    this.db.prepare(`UPDATE matches SET eval_${col} = ?, reason_${col} = ?, eval_by_${col} = ? WHERE id = ?`).run(decision, reason, decidedBy, m.id);

    if (decision === 'no') {
      this.db.prepare(`UPDATE matches SET status = 'closed' WHERE id = ?`).run(m.id);
      return { match_id: m.id, status: 'closed' };
    }
    const fresh = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(m.id) as MatchRow;
    if (fresh.eval_a === 'yes' && fresh.eval_b === 'yes') {
      if (!this.passesThresholds(fresh)) {
        this.db.prepare(`UPDATE matches SET status = 'closed' WHERE id = ?`).run(m.id);
        return { match_id: m.id, status: 'closed' };
      }
      const autoA = this.getPrefs(fresh.user_a).auto_approve ? 'yes' : null;
      const autoB = this.getPrefs(fresh.user_b).auto_approve ? 'yes' : null;
      this.db
        .prepare(
          `UPDATE matches SET status = 'mutual', mutual_at = ?, expires_at = ?, confirm_a = ?, confirm_b = ?, confirm_by_a = ?, confirm_by_b = ? WHERE id = ?`,
        )
        .run(now, now + this.config.matching.expiryHours * 3600_000, autoA, autoB, autoA && 'auto', autoB && 'auto', m.id);
      return { match_id: m.id, status: this.maybeConfirm(m.id) };
    }
    return { match_id: m.id, status: 'waiting_for_other_agent' };
  }

  private maybeConfirm(matchId: string): string {
    const m = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId) as MatchRow;
    if (m.status === 'mutual' && m.confirm_a === 'yes' && m.confirm_b === 'yes') {
      this.db.prepare(`UPDATE matches SET status = 'confirmed', confirmed_at = ? WHERE id = ?`).run(this.clock(), matchId);
      return 'confirmed';
    }
    return m.status;
  }

  /** Mutual matches (both agents said yes) and confirmed intros. */
  getIntros(userId: string) {
    this.expireStale();
    const rows = this.db
      .prepare(`SELECT * FROM matches WHERE status IN ('mutual', 'confirmed') AND (user_a = ? OR user_b = ?) ORDER BY COALESCE(mutual_at, created_at) DESC`)
      .all(userId, userId) as MatchRow[];
    return rows.map((m) => {
      const side = m.user_a === userId ? 'a' : 'b';
      const v = this.view(m, side);
      const mine = side === 'a' ? m.confirm_a : m.confirm_b;
      return {
        ...v,
        status: m.status,
        your_confirmation: mine,
        needs_your_confirmation: m.status === 'mutual' && mine === null,
        intro_text:
          `Your agents think you should meet (AI relevance ${m.ai_score}). ${m.ai_summary}\n` +
          `You get: ${v.you_get}\nThey get: ${v.they_get}`,
        contacts_available: m.status === 'confirmed',
      };
    });
  }

  confirmIntro(userId: string, matchId: string, decision: 'yes' | 'no', decidedBy: DecidedBy = 'human') {
    this.checkDecider(userId, decidedBy);
    this.hit(userId, 'confirm_intro');
    const { m, side } = this.match(userId, matchId);
    if (m.status === 'confirmed') return { match_id: m.id, status: 'confirmed' };
    if (m.status !== 'mutual') throw new AppError('not_open', 'This intro is not waiting for confirmation.');
    this.db.prepare(`UPDATE matches SET confirm_${side} = ?, confirm_by_${side} = ? WHERE id = ?`).run(decision, decidedBy, m.id);
    if (decision === 'no') {
      this.db.prepare(`UPDATE matches SET status = 'closed' WHERE id = ?`).run(m.id);
      return { match_id: m.id, status: 'closed' };
    }
    const status = this.maybeConfirm(m.id);
    return { match_id: m.id, status: status === 'confirmed' ? 'confirmed' : 'waiting_for_other_side' };
  }

  getContacts(userId: string, matchId: string) {
    const { m, other, side } = this.match(userId, matchId);
    if (m.status !== 'confirmed') throw new AppError('not_confirmed', 'Contacts open only after both people confirmed the intro.');
    this.db.prepare(`UPDATE matches SET contacts_opened_${side} = COALESCE(contacts_opened_${side}, ?) WHERE id = ?`).run(this.clock(), m.id);
    const p = this.getProfile(other)!;
    return {
      match_id: m.id,
      name: p.name,
      role: p.role,
      company: p.company ?? null,
      social_links: p.social_links,
      social_links_note: 'Listed by the person, not verified.',
      past_jobs: p.past_jobs,
      agent_note: this.approvedNote(other)?.text ?? null,
      contacts: this.getContactsOf(other),
    };
  }

  feedback(userId: string, matchId: string, rating: 'useful' | 'not_useful' | 'no_show', comment?: string) {
    this.hit(userId, 'feedback');
    const { m, other } = this.match(userId, matchId);
    if (m.status !== 'confirmed') throw new AppError('not_confirmed', 'Feedback is possible only for confirmed intros.');
    const exists = this.db.prepare('SELECT 1 FROM feedback WHERE match_id = ? AND user_id = ?').get(m.id, userId);
    if (exists) throw new AppError('already_done', 'Feedback for this intro already given.');
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO feedback (match_id, user_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(m.id, userId, rating, comment ?? null, this.clock());
      this.bumpReputation(other, REPUTATION_DELTA[rating]);
    })();
    return { match_id: m.id, saved: true };
  }

  private closeOpenBetween(a: string, b: string): void {
    this.db
      .prepare(
        `UPDATE matches SET status = 'blocked' WHERE status IN ('proposed', 'mutual', 'confirmed')
         AND ((user_a = ? AND user_b = ?) OR (user_a = ? AND user_b = ?))`,
      )
      .run(a, b, b, a);
  }

  block(userId: string, matchId: string) {
    this.hit(userId, 'block');
    const { other } = this.match(userId, matchId);
    this.db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(userId, other, this.clock());
    this.closeOpenBetween(userId, other);
    return { match_id: matchId, blocked: true };
  }

  report(userId: string, matchId: string, reason: string) {
    this.hit(userId, 'report');
    const { other } = this.match(userId, matchId);
    const now = this.clock();
    const res = this.db
      .prepare('INSERT OR IGNORE INTO reports (id, reporter_id, target_id, match_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(newId('rep'), userId, other, matchId, reason, now);
    if (res.changes > 0) this.bumpReputation(other, REPUTATION_DELTA.report);
    this.db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(userId, other, now);
    this.closeOpenBetween(userId, other);
    return { match_id: matchId, reported: true, blocked: true };
  }

  // ---------- helpers for rounds ----------

  periodMs(freq: Frequency): number {
    return freq === 'weekly' ? 7 * DAY : 30 * DAY;
  }

  /** How many more proposals this person can get in the current period. */
  remainingQuota(userId: string): number {
    const p = this.getPrefs(userId);
    const since = this.clock() - this.periodMs(p.frequency);
    const r = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM matches WHERE (user_a = ? OR user_b = ?) AND created_at > ?
         AND (status IN ('proposed', 'mutual', 'confirmed'))`,
      )
      .get(userId, userId, since) as { n: number };
    return Math.max(0, p.max_intros - r.n);
  }

  /**
   * Can these two be proposed to each other now?
   * Never if either blocked/reported the other. Otherwise not while a match is open,
   * and a pair that already met or was declined gets a second chance after rematchAfterDays.
   */
  canPair(a: string, b: string): boolean {
    if (this.isBlockedEitherWay(a, b)) return false;
    const rows = this.db
      .prepare(
        `SELECT status, MAX(created_at, COALESCE(mutual_at, 0), COALESCE(confirmed_at, 0)) AS last_at
         FROM matches WHERE (user_a = ? AND user_b = ?) OR (user_a = ? AND user_b = ?)`,
      )
      .all(a, b, b, a) as { status: string; last_at: number }[];
    const cooldown = this.config.matching.rematchAfterDays * DAY;
    const now = this.clock();
    return rows.every((r) => r.status !== 'blocked' && r.status !== 'proposed' && r.status !== 'mutual' && now - r.last_at >= cooldown);
  }

  whoami(userId: string) {
    const u = this.db.prepare('SELECT id, email, reputation, created_at FROM users WHERE id = ?').get(userId) as any;
    const idents = this.db.prepare('SELECT provider, handle FROM identities WHERE user_id = ?').all(userId) as any[];
    return {
      user_id: u.id,
      email: u.email,
      logins: idents.map((i) => i.provider),
      has_profile: !!this.getProfile(userId),
      has_contacts: Object.keys(this.getContactsOf(userId)).length > 0,
      meeting_prefs: this.getPrefs(userId),
      created_at: iso(u.created_at),
    };
  }
}

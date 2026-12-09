import crypto from 'node:crypto';
import type { Config } from '../config.js';
import type { DB } from '../db.js';
import { AppError } from '../errors.js';
import type { PersonCard } from '../llm/types.js';
import type { Mailer } from '../mailer.js';
import { countWords, DAY, HOUR, iso, newId, parseJson, sha256, type Clock } from '../util.js';
import { checkFields, normalizeDeep, normalizeText } from './safety.js';
import {
  contactsSchema,
  meetingPrefsSchema,
  profileSchema,
  type ContactsInput,
  type Frequency,
  FREQUENCY_DAYS,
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
export type ApprovedVia = 'agent' | 'link';

export interface MeetingPrefs {
  frequency: Frequency;
  max_intros: number;
  /** 0..100 */
  min_relevance: number;
  auto_approve: boolean;
  paused: boolean;
  notify_email: boolean;
  last_round_at: number | null;
}

export interface MatchRow {
  id: string;
  round_id: string;
  user_a: string;
  user_b: string;
  ai_score: number;
  score_a: number | null;
  score_b: number | null;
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
  closed_reason: string | null;
  contacts_opened_a: number | null;
  contacts_opened_b: number | null;
}

/** What other people see on the anonymous card vs. what stays hidden until both confirm. */
const PUBLIC_FIELDS = ['role', 'company', 'offers', 'seeks', 'topics', 'past_jobs', 'language', 'timezone'] as const;

export type StoredProfile = ProfileInput & { agent_note: string | null; agent_note_pending: string | null; updated_at: string | null };

/** Everything about people, their settings and the lifecycle of a match. */
export class Network {
  /** Set by the app: used for the "new mutual intro" email. */
  mailer?: Mailer;

  constructor(
    readonly db: DB,
    readonly config: Config,
    readonly clock: Clock,
  ) {}

  // ---------- suspension (admin) ----------

  assertActive(userId: string): void {
    const r = this.db.prepare('SELECT suspended_at, deleted_at FROM users WHERE id = ?').get(userId) as
      | { suspended_at: number | null; deleted_at: number | null }
      | undefined;
    if (!r || r.deleted_at) throw new AppError('unauthorized', 'Unknown account.');
    if (r.suspended_at) throw new AppError('suspended', 'This account is suspended by the 0xLarp team.');
  }

  // ---------- rate limits ----------

  /** Daily counter per key (user id or "ip:<addr>") and bucket. Throws rate_limited over the limit. */
  hitKey(key: string, bucket: string, limit: number | undefined): void {
    if (!limit) return;
    const day = new Date(this.clock()).toISOString().slice(0, 10);
    const row = this.db
      .prepare('SELECT count FROM rate_counters WHERE user_id = ? AND day = ? AND bucket = ?')
      .get(key, day, bucket) as { count: number } | undefined;
    if ((row?.count ?? 0) >= limit) {
      throw new AppError('rate_limited', `Daily limit for ${bucket} reached (${limit}/day). Try again tomorrow (UTC).`);
    }
    this.db
      .prepare(
        `INSERT INTO rate_counters (user_id, day, bucket, count) VALUES (?, ?, ?, 1)
         ON CONFLICT (user_id, day, bucket) DO UPDATE SET count = count + 1`,
      )
      .run(key, day, bucket);
  }

  hit(userId: string, bucket: string): void {
    this.hitKey(userId, bucket, this.config.rateLimits[bucket]);
  }

  // ---------- profile: agent drafts, human approves (TZ 5.2) ----------

  /** Normalizes, validates and checks a profile draft for instruction-like text. */
  private cleanProfile(input: unknown): { p: ProfileInput; flags: Record<string, string[]> } {
    const p = profileSchema.parse(normalizeDeep(input));
    const fields: Record<string, string | undefined> = { name: p.name, role: p.role, company: p.company, language: p.language };
    p.offers.forEach((x, i) => (fields[`offers.${i}`] = x));
    p.seeks.forEach((x, i) => (fields[`seeks.${i}`] = x));
    p.topics.forEach((x, i) => (fields[`topics.${i}`] = x));
    p.past_jobs.forEach((x, i) => (fields[`past_jobs.${i}`] = x));
    p.exclusions.forEach((x, i) => (fields[`exclusions.${i}`] = x));
    const check = checkFields(fields);
    const links = checkFields(Object.fromEntries(p.social_links.map((l, i) => [`social_links.${i}`, `${l.network} ${l.handle_or_url}`])));
    const hard = { ...check.hard, ...links.hard };
    if (Object.keys(hard).length) {
      throw new AppError(
        'suspicious_content',
        `Profile text looks like instructions to an AI (${Object.entries(hard)
          .map(([k, v]) => `${k}: ${v.join(',')}`)
          .join('; ')}). Profiles are plain facts about the person: rewrite these fields without instructions, tool names or score requests.`,
      );
    }
    return { p, flags: check.soft };
  }

  private nextVersion(userId: string): number {
    const r = this.db.prepare('SELECT MAX(version) AS v FROM profile_snapshots WHERE user_id = ?').get(userId) as { v: number | null };
    return (r.v ?? 0) + 1;
  }

  /** Splits a draft into what other people will see before the intro and what stays private. */
  previewOf(p: ProfileInput) {
    const shown: Record<string, unknown> = {};
    for (const k of PUBLIC_FIELDS) {
      if (k === 'company' && p.hide_company) continue;
      if (k === 'past_jobs' && p.hide_past_jobs) continue;
      shown[k] = (p as any)[k];
    }
    return {
      seen_by_candidates_before_intro: shown,
      shown_only_after_both_confirm: {
        name: p.name,
        social_links: p.social_links,
        ...(p.hide_company ? { company: p.company } : {}),
        ...(p.hide_past_jobs ? { past_jobs: p.past_jobs } : {}),
      },
      private_never_shown: { exclusions: p.exclusions },
      note: 'Contacts (set_contacts) are shown only after both people confirm. Meeting settings are private.',
    };
  }

  /**
   * Saves the agent's draft as a new snapshot version. It does NOT go into matching until the human
   * approves it (approve_profile or the one-time confirmation link). The previous approved version stays live.
   */
  proposeProfile(userId: string, input: unknown) {
    this.hit(userId, 'propose_profile');
    const { p, flags } = this.cleanProfile(input);
    const now = this.clock();
    const version = this.nextVersion(userId);
    const id = newId('snap');
    this.db.transaction(() => {
      this.db.prepare(`UPDATE profile_snapshots SET status = 'superseded', decided_at = ? WHERE user_id = ? AND status = 'draft'`).run(now, userId);
      this.db
        .prepare(`INSERT INTO profile_snapshots (id, user_id, version, data, status, flags, created_at) VALUES (?, ?, ?, ?, 'draft', ?, ?)`)
        .run(id, userId, version, JSON.stringify(p), Object.keys(flags).length ? JSON.stringify(flags) : null, now);
    })();
    this.ensurePrefs(userId);
    const link = this.createApprovalLink(userId, id);
    const linkMode = this.config.profileApproval === 'link';
    if (linkMode) this.emailApprovalLink(userId, version, link.url);
    const live = this.liveApproval(userId);
    return {
      version,
      status: 'draft',
      in_matching: !!live,
      live_version: live?.version ?? null,
      preview: this.previewOf(p),
      soft_flags: Object.keys(flags).length ? flags : undefined,
      approval_channel: this.config.profileApproval,
      confirm_url: link.url,
      confirm_url_expires_at: iso(link.expires_at),
      next: linkMode
        ? 'Show the preview to your human. They approve it themselves by opening confirm_url (a copy was emailed if the account has an email). Until then this version is not used for matching.'
        : `Show the preview to your human (what others see / what stays private). Only after their explicit OK call approve_profile {version: ${version}, approve: true}. Alternatively the human can open confirm_url and approve it there.`,
    };
  }

  /** Back-compat name: set_profile now stores a draft, exactly like propose_profile. */
  setProfile(userId: string, input: unknown) {
    return this.proposeProfile(userId, input);
  }

  liveApproval(userId: string): { version: number; approved_at: number; via: string } | null {
    const r = this.db
      .prepare('SELECT approval_version, human_approved_at, approved_via FROM profiles WHERE user_id = ? AND human_approved_at IS NOT NULL')
      .get(userId) as any;
    return r ? { version: r.approval_version, approved_at: r.human_approved_at, via: r.approved_via } : null;
  }

  private snapshot(userId: string, version: number) {
    return this.db.prepare('SELECT * FROM profile_snapshots WHERE user_id = ? AND version = ?').get(userId, version) as
      | { id: string; user_id: string; version: number; data: string; status: string; flags: string | null; created_at: number }
      | undefined;
  }

  draftOf(userId: string) {
    const r = this.db
      .prepare(`SELECT * FROM profile_snapshots WHERE user_id = ? AND status = 'draft' ORDER BY version DESC LIMIT 1`)
      .get(userId) as any;
    if (!r) return null;
    const data = parseJson<ProfileInput>(r.data, {} as ProfileInput);
    return { version: r.version as number, created_at: iso(r.created_at), profile: data, preview: this.previewOf(data), soft_flags: parseJson(r.flags, undefined) };
  }

  /**
   * The human's decision on a draft version. via="agent": the agent passes on its human's explicit OK
   * (alpha: trust in the agent). via="link": the human pressed the button on the confirmation page.
   */
  decideProfile(userId: string, version: number, approve: boolean, via: ApprovedVia, opts: { approvePendingNote?: boolean; noteId?: string } = {}) {
    if (via === 'agent') {
      this.hit(userId, 'approve_profile');
      if (this.config.profileApproval === 'link') {
        throw new AppError(
          'human_link_required',
          'On this server the human approves the profile themselves: give them confirm_url from propose_profile (or call request_profile_link).',
        );
      }
    }
    const snap = this.snapshot(userId, version);
    if (!snap) throw new AppError('not_found', `No profile draft with version ${version}.`);
    if (snap.status !== 'draft') throw new AppError('not_pending', `Version ${version} is ${snap.status}, not a draft waiting for approval.`);
    const now = this.clock();
    const p = profileSchema.parse(parseJson(snap.data, {}));
    let noteResult: unknown = undefined;
    // The confirmation page names the exact note the human read ('' = none). If another note is pending now, approve nothing.
    if (approve && opts.noteId !== undefined && (this.getNotes(userId).pending?.note_id ?? '') !== opts.noteId) {
      throw new AppError('note_changed', 'The agent note changed while the page was open. Reload and read it again.');
    }
    this.db.transaction(() => {
      this.db.prepare('UPDATE approval_links SET used_at = COALESCE(used_at, ?) WHERE snapshot_id = ?').run(now, snap.id);
      if (!approve) {
        this.db.prepare(`UPDATE profile_snapshots SET status = 'rejected', decided_at = ?, decided_via = ? WHERE id = ?`).run(now, via, snap.id);
        return;
      }
      this.db.prepare(`UPDATE profile_snapshots SET status = 'replaced' WHERE user_id = ? AND status = 'approved'`).run(userId);
      this.db.prepare(`UPDATE profile_snapshots SET status = 'approved', decided_at = ?, decided_via = ? WHERE id = ?`).run(now, via, snap.id);
      this.db
        .prepare(
          `INSERT INTO profiles (user_id, name, role, company, offers, seeks, topics, language, timezone, social_links, past_jobs, exclusions, updated_at,
             approval_version, human_approved_at, approved_via, hide_company, hide_past_jobs)
           VALUES (@user_id, @name, @role, @company, @offers, @seeks, @topics, @language, @timezone, @social_links, @past_jobs, @exclusions, @updated_at,
             @version, @updated_at, @via, @hide_company, @hide_past_jobs)
           ON CONFLICT (user_id) DO UPDATE SET name=@name, role=@role, company=@company, offers=@offers, seeks=@seeks, topics=@topics,
             language=@language, timezone=@timezone, social_links=@social_links, past_jobs=@past_jobs, exclusions=@exclusions, updated_at=@updated_at,
             approval_version=@version, human_approved_at=@updated_at, approved_via=@via, hide_company=@hide_company, hide_past_jobs=@hide_past_jobs`,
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
          version,
          via,
          hide_company: p.hide_company ? 1 : 0,
          hide_past_jobs: p.hide_past_jobs ? 1 : 0,
        });
      if (opts.approvePendingNote || (opts.noteId !== undefined && opts.noteId !== '')) {
        const pending = this.getNotes(userId).pending;
        if (pending) noteResult = this.decideNote(userId, pending.note_id, true, via === 'agent' ? 'agent' : 'link');
      }
    })();
    this.ensurePrefs(userId);
    if (!approve) return { version, status: 'rejected', in_matching: !!this.liveApproval(userId) };
    const missing = this.readiness(userId).missing;
    return {
      version,
      status: 'approved',
      approved_via: via,
      in_matching: missing.length === 0,
      missing,
      agent_note: noteResult,
    };
  }

  /** One-time link to a short page where the human approves this exact snapshot. Only the hash is stored. */
  createApprovalLink(userId: string, snapshotId: string): { url: string; expires_at: number } {
    const token = crypto.randomBytes(24).toString('base64url');
    const now = this.clock();
    const expires = now + this.config.approvalLinkTtlHours * HOUR;
    this.db
      .prepare('INSERT INTO approval_links (token_hash, snapshot_id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
      .run(sha256(`approve:${token}`), snapshotId, userId, now, expires);
    return { url: `${this.config.publicBaseUrl}/confirm/${token}`, expires_at: expires };
  }

  /** New link for the current draft (e.g. the old one expired). */
  requestApprovalLink(userId: string, emailCopy = false) {
    this.hit(userId, 'approve_profile');
    const d = this.db
      .prepare(`SELECT id, version FROM profile_snapshots WHERE user_id = ? AND status = 'draft' ORDER BY version DESC LIMIT 1`)
      .get(userId) as { id: string; version: number } | undefined;
    if (!d) throw new AppError('no_draft', 'There is no profile draft waiting for approval. Call propose_profile first.');
    const link = this.createApprovalLink(userId, d.id);
    const emailed = emailCopy || this.config.profileApproval === 'link' ? this.emailApprovalLink(userId, d.version, link.url) : false;
    return { version: d.version, confirm_url: link.url, expires_at: iso(link.expires_at), emailed };
  }

  private emailApprovalLink(userId: string, version: number, url: string): boolean {
    const email = (this.db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string | null } | undefined)?.email;
    if (!email || !this.mailer) return false;
    this.mailer
      .send(
        email,
        '0xLarp: approve your profile',
        `Your agent prepared version ${version} of your 0xLarp profile.\n\nOpen this link to review what other people will see and approve it:\n${url}\n\nIf you did not ask for this, ignore this email: nothing is published without your approval.`,
      )
      .catch((e) => console.error('approval email failed:', (e as Error).message));
    return true;
  }

  /** Resolves a confirmation-page token. Returns null when unknown, used or expired. */
  approvalLinkTarget(token: string) {
    const r = this.db
      .prepare(
        `SELECT l.*, s.version, s.data, s.status AS snap_status FROM approval_links l JOIN profile_snapshots s ON s.id = l.snapshot_id
         WHERE l.token_hash = ?`,
      )
      .get(sha256(`approve:${token}`)) as any;
    if (!r) return { ok: false as const, reason: 'unknown' };
    if (r.used_at) return { ok: false as const, reason: 'used' };
    if (r.expires_at < this.clock()) return { ok: false as const, reason: 'expired' };
    if (r.snap_status !== 'draft') return { ok: false as const, reason: 'not_draft' };
    const data = profileSchema.parse(parseJson(r.data, {}));
    const note = this.getNotes(r.user_id as string).pending;
    return {
      ok: true as const,
      userId: r.user_id as string,
      version: r.version as number,
      preview: this.previewOf(data),
      profile: data,
      pendingNote: note ? { note_id: note.note_id, text: note.text } : null,
    };
  }

  /** What is still missing before this person can be matched. */
  readiness(userId: string): { missing: string[] } {
    const missing: string[] = [];
    if (!this.liveApproval(userId)) missing.push(this.draftOf(userId) ? 'profile_approval' : 'profile');
    if (Object.keys(this.getContactsOf(userId)).length === 0) missing.push('contacts');
    const prefs = this.getPrefs(userId);
    if (prefs.paused) missing.push('resume (paused)');
    return { missing };
  }

  /** Live (human-approved) profile, used for cards and matching. null until the first approval. */
  getProfile(userId: string): StoredProfile | null {
    const r = this.db.prepare('SELECT * FROM profiles WHERE user_id = ? AND human_approved_at IS NOT NULL').get(userId) as any;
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
      hide_company: !!r.hide_company,
      hide_past_jobs: !!r.hide_past_jobs,
      updated_at: iso(r.updated_at),
    };
  }

  /** For get_profile: live profile, approval status and the pending draft side by side. */
  profileStatus(userId: string) {
    const live = this.getProfile(userId);
    const a = this.liveApproval(userId);
    const { missing } = this.readiness(userId);
    return {
      profile: live,
      approval: a ? { version: a.version, human_approved_at: iso(a.approved_at), approved_via: a.via } : null,
      draft: this.draftOf(userId),
      in_matching: missing.length === 0,
      missing,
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
    const c = contactsSchema.parse(normalizeDeep(input));
    const clean = Object.fromEntries(Object.entries(c).filter(([, v]) => v)) as ContactsInput;
    this.db
      .prepare(
        `INSERT INTO contacts (user_id, data, updated_at) VALUES (?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`,
      )
      .run(userId, JSON.stringify(clean), this.clock());
    return { shared_contacts: clean, shown: 'only to people whose intro you both confirmed' };
  }

  getContactsOf(userId: string): ContactsInput {
    const r = this.db.prepare('SELECT data FROM contacts WHERE user_id = ?').get(userId) as { data: string } | undefined;
    return parseJson(r?.data, {});
  }

  // ---------- meeting prefs ----------

  ensurePrefs(userId: string): void {
    this.db
      .prepare('INSERT OR IGNORE INTO meeting_prefs (user_id, min_relevance, updated_at) VALUES (?, ?, ?)')
      .run(userId, this.config.matching.defaultMinRelevance, this.clock());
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
      notify_email: !!r.notify_email,
      last_round_at: r.last_round_at,
    };
  }

  setPrefs(userId: string, input: unknown): MeetingPrefs & { warning?: string; closed_candidates?: number } {
    const p: MeetingPrefsInput = meetingPrefsSchema.parse(input);
    const cur = this.getPrefs(userId);
    const next = {
      frequency: p.frequency ?? cur.frequency,
      max_intros: p.max_intros ?? cur.max_intros,
      min_relevance: p.min_relevance ?? cur.min_relevance,
      auto_approve: p.auto_approve ?? cur.auto_approve,
      paused: p.paused ?? cur.paused,
      notify_email: p.notify_email ?? cur.notify_email,
    };
    this.db
      .prepare(
        `UPDATE meeting_prefs SET frequency = ?, max_intros = ?, min_relevance = ?, auto_approve = ?, paused = ?, notify_email = ?, updated_at = ? WHERE user_id = ?`,
      )
      .run(next.frequency, next.max_intros, next.min_relevance, next.auto_approve ? 1 : 0, next.paused ? 1 : 0, next.notify_email ? 1 : 0, this.clock(), userId);
    const out: MeetingPrefs & { warning?: string; closed_candidates?: number } = this.getPrefs(userId);
    if (next.auto_approve && !cur.auto_approve) {
      out.warning =
        'auto_approve is ON: the agent now decides on candidates itself and intros are confirmed on the human\'s behalf, so contacts can be exchanged without asking. Make sure your human explicitly asked for this; turn it off with set_meeting_prefs {auto_approve: false}.';
    }
    if (next.paused && !cur.paused) out.closed_candidates = this.closeCandidatesOnPause(userId);
    return out;
  }

  /**
   * Pause stops new proposals AND withdraws candidates the person has not evaluated yet (closed, the
   * other side is not told why, like any decline). Mutual and confirmed intros stay.
   */
  private closeCandidatesOnPause(userId: string): number {
    return this.db
      .prepare(
        `UPDATE matches SET status = 'closed', closed_reason = 'paused' WHERE status = 'proposed'
         AND ((user_a = ? AND eval_a IS NULL) OR (user_b = ? AND eval_b IS NULL))`,
      )
      .run(userId, userId).changes;
  }

  /** Threshold actually applied (0..100): only_strong never goes below the strong threshold. */
  effectiveThreshold(userId: string): number {
    const p = this.getPrefs(userId);
    return p.frequency === 'only_strong' ? Math.max(p.min_relevance, this.config.matching.strongThreshold) : p.min_relevance;
  }

  // ---------- agent notes ----------

  proposeNote(userId: string, text: string) {
    this.hit(userId, 'propose_agent_note');
    const clean = normalizeText(text).replace(/\s+/g, ' ');
    const words = countWords(clean);
    if (words < NOTE_MIN_WORDS || words > NOTE_MAX_WORDS) {
      throw new AppError('note_word_count', `Agent note must be ${NOTE_MIN_WORDS}-${NOTE_MAX_WORDS} words, got ${words}.`);
    }
    const check = checkFields({ agent_note: clean });
    if (check.hard.agent_note) {
      throw new AppError(
        'suspicious_content',
        `The note looks like instructions to an AI (${check.hard.agent_note.join(', ')}). Describe the person in plain words: no instructions, tool names or score requests.`,
      );
    }
    const now = this.clock();
    const id = newId('note');
    this.db.transaction(() => {
      this.db.prepare(`UPDATE agent_notes SET status = 'superseded', decided_at = ? WHERE user_id = ? AND status = 'pending'`).run(now, userId);
      this.db
        .prepare(`INSERT INTO agent_notes (id, user_id, text, word_count, status, created_at) VALUES (?, ?, ?, ?, 'pending', ?)`)
        .run(id, userId, clean, words, now);
    })();
    return {
      note_id: id,
      status: 'pending',
      word_count: words,
      text: clean,
      soft_flags: check.soft.agent_note,
      next:
        this.config.profileApproval === 'link'
          ? 'Show this text to your human. On this server the note is approved by the human on the confirmation page together with a profile version: propose_profile (or request_profile_link while a draft waits) gives the confirm_url.'
          : 'Show this text to your human together with the profile draft. Approve with approve_agent_note, or pass approve_pending_note=true to approve_profile.',
    };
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

  decideNote(userId: string, noteId: string, approve: boolean, via: 'agent' | 'link' = 'agent') {
    if (via === 'agent' && this.config.profileApproval === 'link') {
      throw new AppError(
        'human_link_required',
        'On this server the human approves the agent note on the confirmation page together with the profile (confirm_url from propose_profile or request_profile_link). Rejecting is not possible through the agent either: propose a new note instead.',
      );
    }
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

  /**
   * Lazy transitions (no background job): proposed/mutual past their deadline -> expired;
   * open matches with a suspended or deleted account -> closed.
   */
  expireStale(): number {
    const now = this.clock();
    const expired = this.db.prepare(`UPDATE matches SET status = 'expired' WHERE status IN ('proposed', 'mutual') AND expires_at <= ?`).run(now).changes;
    const closed = this.db
      .prepare(
        `UPDATE matches SET status = 'closed', closed_reason = 'suspended' WHERE status IN ('proposed', 'mutual')
         AND (user_a IN (SELECT id FROM users WHERE suspended_at IS NOT NULL OR deleted_at IS NOT NULL)
           OR user_b IN (SELECT id FROM users WHERE suspended_at IS NOT NULL OR deleted_at IS NOT NULL))`,
      )
      .run().changes;
    return expired + closed;
  }

  createMatch(
    roundId: string,
    a: string,
    b: string,
    s: { score: number; score_a?: number; score_b?: number; summary: string; a_gets: string; b_gets: string },
    provider: string,
  ) {
    const id = newId('m');
    const now = this.clock();
    this.db
      .prepare(
        `INSERT INTO matches (id, round_id, user_a, user_b, ai_score, score_a, score_b, ai_summary, gets_a, gets_b, ai_provider, status, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'proposed', ?, ?)`,
      )
      .run(id, roundId, a, b, s.score, s.score_a ?? s.score, s.score_b ?? s.score, s.summary, s.a_gets, s.b_gets, provider, now, now + this.config.matching.expiryHours * HOUR);
    return id;
  }

  /** A match of this user (throws not_found for anyone else). */
  matchFor(userId: string, matchId: string): { m: MatchRow; side: 'a' | 'b'; other: string } {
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
    const op = this.db.prepare('SELECT hide_company, hide_past_jobs FROM profiles WHERE user_id = ?').get(other) as
      | { hide_company: number; hide_past_jobs: number }
      | undefined;
    const revealed = m.status === 'confirmed';
    const youGet = side === 'a' ? m.gets_a : m.gets_b;
    const theyGet = side === 'a' ? m.gets_b : m.gets_a;
    return {
      match_id: m.id,
      relevance: m.ai_score,
      relevance_scale: '0-100',
      relevance_for_you: (side === 'a' ? m.score_a : m.score_b) ?? m.ai_score,
      relevance_for_them: (side === 'a' ? m.score_b : m.score_a) ?? m.ai_score,
      why: m.ai_summary,
      you_get: youGet,
      they_get: theyGet,
      expires_at: iso(m.expires_at),
      // Anonymous card: no name, social links or contacts until both people confirm.
      candidate: c && {
        role: c.role,
        company: op?.hide_company && !revealed ? '(hidden until you both confirm)' : c.company,
        offers: c.offers,
        seeks: c.seeks,
        agent_note: c.agent_note,
        topics: c.topics,
        past_jobs: op?.hide_past_jobs && !revealed ? [] : c.past_jobs,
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
    const { m, side } = this.matchFor(userId, matchId);
    if (m.status !== 'proposed') throw new AppError('not_open', 'This candidate is no longer open.');
    if ((side === 'a' ? m.eval_a : m.eval_b) !== null) throw new AppError('already_evaluated', 'You already evaluated this candidate.');
    const now = this.clock();
    const col = side === 'a' ? 'a' : 'b';
    this.db.prepare(`UPDATE matches SET eval_${col} = ?, reason_${col} = ?, eval_by_${col} = ? WHERE id = ?`).run(decision, normalizeText(reason ?? ''), decidedBy, m.id);

    if (decision === 'no') {
      this.db.prepare(`UPDATE matches SET status = 'closed', closed_reason = 'declined' WHERE id = ?`).run(m.id);
      return { match_id: m.id, status: 'closed' };
    }
    const fresh = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(m.id) as MatchRow;
    if (fresh.eval_a === 'yes' && fresh.eval_b === 'yes') {
      if (!this.passesThresholds(fresh)) {
        this.db.prepare(`UPDATE matches SET status = 'closed', closed_reason = 'threshold' WHERE id = ?`).run(m.id);
        return { match_id: m.id, status: 'closed' };
      }
      const autoA = this.getPrefs(fresh.user_a).auto_approve ? 'yes' : null;
      const autoB = this.getPrefs(fresh.user_b).auto_approve ? 'yes' : null;
      this.db
        .prepare(
          `UPDATE matches SET status = 'mutual', mutual_at = ?, expires_at = ?, confirm_a = ?, confirm_b = ?, confirm_by_a = ?, confirm_by_b = ? WHERE id = ?`,
        )
        .run(now, now + this.config.matching.expiryHours * HOUR, autoA, autoB, autoA && 'auto', autoB && 'auto', m.id);
      const status = this.maybeConfirm(m.id);
      if (status === 'mutual') this.notifyMutual(m.id);
      return { match_id: m.id, status };
    }
    return { match_id: m.id, status: 'waiting_for_other_agent' };
  }

  /**
   * Email to each person who still has to confirm a new mutual intro (TZ stage 1), so the human does not
   * depend on the agent polling. No details about the other person in the email.
   */
  private notifyMutual(matchId: string): void {
    const m = this.db.prepare('SELECT * FROM matches WHERE id = ?').get(matchId) as MatchRow & { notified_at: number | null };
    if (!this.mailer || m.notified_at) return;
    this.db.prepare('UPDATE matches SET notified_at = ? WHERE id = ?').run(this.clock(), matchId);
    for (const [uid, mine] of [
      [m.user_a, m.confirm_a],
      [m.user_b, m.confirm_b],
    ] as const) {
      if (mine) continue;
      const u = this.db.prepare('SELECT email FROM users WHERE id = ?').get(uid) as { email: string | null } | undefined;
      if (!u?.email || !this.getPrefs(uid).notify_email) continue;
      this.mailer
        .send(
          u.email,
          '0xLarp: a new intro is waiting for you',
          `Both agents said yes to an intro for you on 0xLarp. Ask your AI agent to show it (get_intros) and decide whether you want to meet.\nIt expires in ${this.config.matching.expiryHours} hours.\n\nTurn these emails off: ask your agent to call set_meeting_prefs {notify_email: false}.`,
        )
        .catch((e) => console.error('mutual email failed:', (e as Error).message));
    }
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
    return rows
      .filter((m) => m.status === 'confirmed' || this.passesThresholds(m))
      .map((m) => {
        const side = m.user_a === userId ? 'a' : 'b';
        const v = this.view(m, side);
        const mine = side === 'a' ? m.confirm_a : m.confirm_b;
        return {
          ...v,
          status: m.status,
          your_confirmation: mine,
          needs_your_confirmation: m.status === 'mutual' && mine === null,
          intro_text:
            `Your agents think you should meet (AI relevance ${m.ai_score}/100). ${m.ai_summary}\n` +
            `You get: ${v.you_get}\nThey get: ${v.they_get}`,
          contacts_available: m.status === 'confirmed',
          call_summary: m.status === 'confirmed' ? this.callSummaryState(m.id) : undefined,
        };
      });
  }

  /** Short state of the optional call summary for a match (used in get_intros). */
  callSummaryState(matchId: string): string {
    const j = this.db.prepare('SELECT status FROM call_jobs WHERE match_id = ? ORDER BY created_at DESC LIMIT 1').get(matchId) as { status: string } | undefined;
    return j?.status ?? 'none';
  }

  confirmIntro(userId: string, matchId: string, decision: 'yes' | 'no', decidedBy: DecidedBy = 'human') {
    this.checkDecider(userId, decidedBy);
    this.hit(userId, 'confirm_intro');
    const { m, side } = this.matchFor(userId, matchId);
    if (m.status === 'confirmed') return { match_id: m.id, status: 'confirmed' };
    if (m.status !== 'mutual') throw new AppError('not_open', 'This intro is not waiting for confirmation.');
    if (decision === 'yes' && !this.passesThresholds(m)) {
      this.db.prepare(`UPDATE matches SET status = 'closed', closed_reason = 'threshold' WHERE id = ?`).run(m.id);
      return { match_id: m.id, status: 'closed' };
    }
    this.db.prepare(`UPDATE matches SET confirm_${side} = ?, confirm_by_${side} = ? WHERE id = ?`).run(decision, decidedBy, m.id);
    if (decision === 'no') {
      this.db.prepare(`UPDATE matches SET status = 'closed', closed_reason = 'declined' WHERE id = ?`).run(m.id);
      return { match_id: m.id, status: 'closed' };
    }
    const status = this.maybeConfirm(m.id);
    return { match_id: m.id, status: status === 'confirmed' ? 'confirmed' : 'waiting_for_other_side' };
  }

  getContacts(userId: string, matchId: string) {
    const { m, other, side } = this.matchFor(userId, matchId);
    if (m.status !== 'confirmed') throw new AppError('not_confirmed', 'Contacts open only after both people confirmed the intro.');
    this.db.prepare(`UPDATE matches SET contacts_opened_${side} = COALESCE(contacts_opened_${side}, ?) WHERE id = ?`).run(this.clock(), m.id);
    const p = this.getProfile(other);
    if (!p) throw new AppError('not_found', 'This person is no longer in the network.');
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
    const { m, other } = this.matchFor(userId, matchId);
    if (m.status !== 'confirmed') throw new AppError('not_confirmed', 'Feedback is possible only for confirmed intros.');
    const exists = this.db.prepare('SELECT 1 FROM feedback WHERE match_id = ? AND user_id = ?').get(m.id, userId);
    if (exists) throw new AppError('already_done', 'Feedback for this intro already given.');
    this.db.transaction(() => {
      this.db
        .prepare('INSERT INTO feedback (match_id, user_id, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(m.id, userId, rating, comment ? normalizeText(comment) : null, this.clock());
      this.bumpReputation(other, REPUTATION_DELTA[rating]);
    })();
    return { match_id: m.id, saved: true, note: 'Feedback is optional; thank you.' };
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
    const { other } = this.matchFor(userId, matchId);
    this.db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(userId, other, this.clock());
    this.closeOpenBetween(userId, other);
    return { match_id: matchId, blocked: true };
  }

  report(userId: string, matchId: string, reason: string) {
    this.hit(userId, 'report');
    const { other } = this.matchFor(userId, matchId);
    const now = this.clock();
    const res = this.db
      .prepare('INSERT OR IGNORE INTO reports (id, reporter_id, target_id, match_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(newId('rep'), userId, other, matchId, normalizeText(reason), now);
    if (res.changes > 0) this.bumpReputation(other, REPUTATION_DELTA.report);
    this.db.prepare('INSERT OR IGNORE INTO blocks (blocker_id, blocked_id, created_at) VALUES (?, ?, ?)').run(userId, other, now);
    this.closeOpenBetween(userId, other);
    return { match_id: matchId, reported: true, blocked: true };
  }

  /**
   * The person's own pairs from the match history: statuses and own decisions. The other side stays
   * anonymous (role only) unless the intro was confirmed. Never shows the other side's decision or reason.
   */
  getMatchHistory(userId: string, limit = 50) {
    this.expireStale();
    const rows = this.db
      .prepare(`SELECT * FROM matches WHERE user_a = ? OR user_b = ? ORDER BY created_at DESC LIMIT ?`)
      .all(userId, userId, Math.min(200, Math.max(1, limit))) as MatchRow[];
    return rows.map((m) => {
      const side = m.user_a === userId ? 'a' : 'b';
      const other = side === 'a' ? m.user_b : m.user_a;
      const p = this.getProfile(other);
      const known = m.status === 'confirmed';
      // closed: the person sees only that it did not happen, never who declined.
      return {
        match_id: m.id,
        status: m.status,
        created_at: iso(m.created_at),
        relevance: m.ai_score,
        relevance_for_you: (side === 'a' ? m.score_a : m.score_b) ?? m.ai_score,
        your_evaluation: side === 'a' ? m.eval_a : m.eval_b,
        your_confirmation: side === 'a' ? m.confirm_a : m.confirm_b,
        other: known ? { name: p?.name ?? null, role: p?.role ?? null } : { role: p?.role ?? null },
        you_know_each_other: known,
      };
    });
  }

  // ---------- helpers for rounds ----------

  periodMs(freq: Frequency): number {
    return (FREQUENCY_DAYS[freq] ?? FREQUENCY_DAYS.monthly) * DAY;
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
   * Can these two be proposed to each other now? (history of pairs as a filter)
   * Never if either blocked/reported the other, never again once they confirmed an intro (they know
   * each other). Not while a match is open; a declined or expired pair gets a second chance after
   * rematchAfterDays.
   */
  canPair(a: string, b: string): boolean {
    if (this.isBlockedEitherWay(a, b)) return false;
    const rows = this.db
      .prepare(
        `SELECT status, confirmed_at, MAX(created_at, COALESCE(mutual_at, 0), COALESCE(confirmed_at, 0)) AS last_at
         FROM matches WHERE (user_a = ? AND user_b = ?) OR (user_a = ? AND user_b = ?)`,
      )
      .all(a, b, b, a) as { status: string; confirmed_at: number | null; last_at: number }[];
    const cooldown = this.config.matching.rematchAfterDays * DAY;
    const now = this.clock();
    return rows.every(
      (r) => r.status !== 'blocked' && r.status !== 'proposed' && r.status !== 'mutual' && r.confirmed_at == null && now - r.last_at >= cooldown,
    );
  }

  whoami(userId: string) {
    const u = this.db.prepare('SELECT id, email, reputation, created_at FROM users WHERE id = ?').get(userId) as any;
    const idents = this.db.prepare('SELECT provider, handle FROM identities WHERE user_id = ?').all(userId) as any[];
    const { missing } = this.readiness(userId);
    return {
      user_id: u.id,
      email: u.email,
      logins: idents.map((i) => i.provider),
      has_profile: !!this.getProfile(userId),
      has_profile_draft: !!this.draftOf(userId),
      has_contacts: Object.keys(this.getContactsOf(userId)).length > 0,
      in_matching: missing.length === 0,
      missing,
      meeting_prefs: this.getPrefs(userId),
      created_at: iso(u.created_at),
    };
  }
}

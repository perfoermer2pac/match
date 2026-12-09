import { AppError } from '../errors.js';
import type { LlmProvider } from '../llm/types.js';
import { DAY, iso, newId, parseJson } from '../util.js';
import type { Network } from './network.js';
import { normalizeText } from './safety.js';

/**
 * Optional call summary (TZ 5.7, state machine 6.4).
 *   awaiting_consent -> refused   (someone said no, or did not answer within consentTtlDays)
 *   awaiting_consent -> withdrawn (a consent was withdrawn before processing)
 *   awaiting_consent -> ready     (both said yes)
 *   ready            -> withdrawn
 *   ready            -> processing (a transcript was submitted)
 *   processing       -> done       (one summary for both) | ready (AI failed, submit again)
 *   done             -> deleted    (either side asked to delete it)
 * Rules: two explicit consents per match; the transcript is pasted by a person (manual input);
 * the raw transcript is deleted after transcriptRetentionDays (or right away with keep_transcript=false);
 * only the two participants see the summary; it is never used for matching.
 */
export type CallJobStatus = 'awaiting_consent' | 'ready' | 'processing' | 'done' | 'refused' | 'withdrawn' | 'deleted';
const ACTIVE: CallJobStatus[] = ['awaiting_consent', 'ready', 'processing', 'done'];

interface JobRow {
  id: string;
  match_id: string;
  status: CallJobStatus;
  requested_by: string;
  keep_transcript: number;
  error: string | null;
  created_at: number;
  updated_at: number;
}

export class CallSummaries {
  constructor(
    private net: Network,
    private llm: LlmProvider,
  ) {}

  private get db() {
    return this.net.db;
  }

  private now(): number {
    return this.net.clock();
  }

  /** Lazy timers: unanswered consents expire, raw transcripts are purged after the retention period. */
  sweep(): { refused: number; purged: number } {
    const now = this.now();
    const ttl = this.net.config.calls.consentTtlDays * DAY;
    const refused = this.db
      .prepare(`UPDATE call_jobs SET status = 'refused', updated_at = ? WHERE status = 'awaiting_consent' AND created_at <= ?`)
      .run(now, now - ttl).changes;
    const purged = this.db.prepare('DELETE FROM call_transcripts WHERE purge_at <= ?').run(now).changes;
    return { refused, purged };
  }

  private confirmedMatch(userId: string, matchId: string) {
    const r = this.net.matchFor(userId, matchId);
    if (r.m.status !== 'confirmed') throw new AppError('not_confirmed', 'A call summary is possible only after both people confirmed the intro.');
    return r;
  }

  private activeJob(matchId: string): JobRow | undefined {
    return this.db
      .prepare(`SELECT * FROM call_jobs WHERE match_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 1`)
      .get(matchId, ...ACTIVE) as JobRow | undefined;
  }

  private setStatus(jobId: string, status: CallJobStatus, error: string | null = null): void {
    this.db.prepare('UPDATE call_jobs SET status = ?, error = ?, updated_at = ? WHERE id = ?').run(status, error, this.now(), jobId);
  }

  private consents(jobId: string) {
    return this.db.prepare('SELECT user_id, decision, withdrawn_at FROM call_consents WHERE job_id = ?').all(jobId) as {
      user_id: string;
      decision: string;
      withdrawn_at: number | null;
    }[];
  }

  /** State for one participant (never the transcript). */
  state(userId: string, matchId: string) {
    this.sweep();
    const { other } = this.net.matchFor(userId, matchId);
    const job = this.db.prepare('SELECT * FROM call_jobs WHERE match_id = ? ORDER BY created_at DESC LIMIT 1').get(matchId) as JobRow | undefined;
    if (!job) return { match_id: matchId, status: 'none', next: 'Either side can propose a call summary with consent_call_summary {decision: "yes"}.' };
    const c = this.consents(job.id);
    const mine = c.find((x) => x.user_id === userId);
    const theirs = c.find((x) => x.user_id === other);
    const consent = (x?: { decision: string; withdrawn_at: number | null }) => (!x ? 'not_answered' : x.withdrawn_at ? 'withdrawn' : x.decision);
    const hasTranscript = !!this.db.prepare('SELECT 1 FROM call_transcripts WHERE job_id = ?').get(job.id);
    const next: Record<string, string> = {
      awaiting_consent: mine?.decision === 'yes' ? 'Waiting for the other person to agree. Nothing is processed until both agree.' : 'Ask your human whether they agree to a summary of this call; then consent_call_summary.',
      ready: 'Both agreed. Your human can paste the call transcript: submit_call_transcript.',
      processing: 'The summary is being prepared.',
      done: 'Show the summary to your human. Either side can delete it with delete_call_summary.',
      refused: 'Someone declined or did not answer. No summary for this call.',
      withdrawn: 'Consent was withdrawn before processing. Nothing was processed.',
      deleted: 'The summary was deleted on request.',
    };
    return {
      match_id: matchId,
      status: job.status,
      your_consent: consent(mine),
      other_consent: consent(theirs),
      transcript_stored: hasTranscript,
      last_error: job.error ?? undefined,
      next: next[job.status],
    };
  }

  consent(userId: string, matchId: string, decision: 'yes' | 'no') {
    this.net.hit(userId, 'call_summary');
    this.sweep();
    const { other } = this.confirmedMatch(userId, matchId);
    const now = this.now();
    let job = this.activeJob(matchId);
    if (job && (job.status === 'processing' || job.status === 'done')) {
      throw new AppError('already_processed', 'This call was already summarized. Use delete_call_summary to remove it.');
    }
    if (!job) {
      if (decision === 'no') return { match_id: matchId, status: 'none', note: 'Nothing to decline: no summary was proposed.' };
      const id = newId('call');
      this.db
        .prepare(`INSERT INTO call_jobs (id, match_id, status, requested_by, created_at, updated_at) VALUES (?, ?, 'awaiting_consent', ?, ?, ?)`)
        .run(id, matchId, userId, now, now);
      job = this.db.prepare('SELECT * FROM call_jobs WHERE id = ?').get(id) as JobRow;
    }
    this.db
      .prepare(
        `INSERT INTO call_consents (job_id, match_id, user_id, decision, consented_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (job_id, user_id) DO UPDATE SET decision = excluded.decision, consented_at = excluded.consented_at, withdrawn_at = NULL`,
      )
      .run(job.id, matchId, userId, decision, now);
    if (decision === 'no') {
      this.setStatus(job.id, 'refused');
    } else {
      const c = this.consents(job.id);
      const both = [userId, other].every((u) => c.some((x) => x.user_id === u && x.decision === 'yes' && !x.withdrawn_at));
      if (both) this.setStatus(job.id, 'ready');
    }
    return this.state(userId, matchId);
  }

  withdraw(userId: string, matchId: string) {
    this.net.hit(userId, 'call_summary');
    this.sweep();
    this.net.matchFor(userId, matchId);
    const job = this.activeJob(matchId);
    if (!job) throw new AppError('not_found', 'No call summary in progress for this intro.');
    if (job.status === 'processing' || job.status === 'done') {
      throw new AppError('too_late', 'Already processed. Use delete_call_summary to delete the summary and the transcript.');
    }
    this.db.prepare('UPDATE call_consents SET withdrawn_at = ? WHERE job_id = ? AND user_id = ?').run(this.now(), job.id, userId);
    this.setStatus(job.id, 'withdrawn');
    return this.state(userId, matchId);
  }

  async submit(userId: string, matchId: string, transcript: string, keepTranscript = true) {
    this.net.hit(userId, 'submit_call_transcript');
    this.sweep();
    this.confirmedMatch(userId, matchId);
    const job = this.activeJob(matchId);
    if (!job || job.status !== 'ready') {
      throw new AppError('no_consent', 'Both people must agree first (consent_call_summary from both sides). Without two consents the transcript is not accepted.');
    }
    const text = normalizeText(transcript, true);
    const max = this.net.config.calls.maxTranscriptChars;
    if (text.length < 50) throw new AppError('invalid_input', 'The transcript is too short to summarize.');
    if (text.length > max) throw new AppError('too_large', `The transcript is longer than ${max} characters: shorten it or split out the relevant part.`);
    const now = this.now();
    const purgeAt = keepTranscript ? now + this.net.config.calls.transcriptRetentionDays * DAY : now;
    // Claim the job atomically, so two submissions cannot both process.
    const claimed = this.db.prepare(`UPDATE call_jobs SET status = 'processing', keep_transcript = ?, error = NULL, updated_at = ? WHERE id = ? AND status = 'ready'`).run(keepTranscript ? 1 : 0, now, job.id).changes;
    if (!claimed) throw new AppError('busy', 'This call is already being processed.');
    this.db
      .prepare(
        `INSERT INTO call_transcripts (job_id, match_id, submitted_by, text, created_at, purge_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (job_id) DO UPDATE SET text = excluded.text, submitted_by = excluded.submitted_by, created_at = excluded.created_at, purge_at = excluded.purge_at`,
      )
      .run(job.id, matchId, userId, text, now, purgeAt);
    try {
      const s = await this.llm.summarizeCall(text);
      // Consent could have been withdrawn or the job deleted meanwhile: only finish a job still processing.
      const still = this.db.prepare('SELECT status FROM call_jobs WHERE id = ?').get(job.id) as { status: string };
      if (still.status !== 'processing') throw new AppError('cancelled', 'The summary was cancelled while processing.');
      this.db.transaction(() => {
        this.db
          .prepare(
            `INSERT INTO call_summaries (id, job_id, match_id, summary, key_points, agreements, next_steps, provider, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(newId('sum'), job.id, matchId, s.summary, JSON.stringify(s.key_points), JSON.stringify(s.agreements), JSON.stringify(s.next_steps), this.llm.name, this.now());
        this.setStatus(job.id, 'done');
        if (!keepTranscript) this.db.prepare('DELETE FROM call_transcripts WHERE job_id = ?').run(job.id);
      })();
    } catch (e) {
      this.db.prepare('DELETE FROM call_transcripts WHERE job_id = ?').run(job.id);
      const cur = this.db.prepare('SELECT status FROM call_jobs WHERE id = ?').get(job.id) as { status: string };
      if (cur.status === 'processing') this.setStatus(job.id, 'ready', `summary failed: ${(e as Error).message.slice(0, 200)}`);
      if (e instanceof AppError) throw e;
      throw new AppError('summary_failed', 'The AI could not summarize this transcript. Nothing was kept; you can submit it again.');
    }
    return this.get(userId, matchId);
  }

  /** The summary, visible only to the two participants of this match. */
  get(userId: string, matchId: string) {
    this.sweep();
    const { side } = this.net.matchFor(userId, matchId);
    const job = this.activeJob(matchId);
    if (!job || job.status !== 'done') return this.state(userId, matchId);
    const s = this.db.prepare('SELECT * FROM call_summaries WHERE job_id = ?').get(job.id) as any;
    this.db.prepare(`UPDATE call_summaries SET seen_${side} = COALESCE(seen_${side}, ?) WHERE id = ?`).run(this.now(), s.id);
    const t = this.db.prepare('SELECT purge_at FROM call_transcripts WHERE job_id = ?').get(job.id) as { purge_at: number } | undefined;
    return {
      match_id: matchId,
      status: 'done',
      summary: s.summary,
      key_points: parseJson(s.key_points, []),
      agreements: parseJson(s.agreements, []),
      next_steps: parseJson(s.next_steps, []),
      made_by: this.llm.isMock || String(s.provider).startsWith('MOCK') ? 'MOCK (not a real AI summary)' : s.provider,
      created_at: iso(s.created_at),
      raw_transcript_deleted_at: t ? iso(t.purge_at) : 'already deleted',
      visible_to: 'only the two of you',
    };
  }

  /** Either side: deletes the summary and the raw transcript (or cancels a pending one). */
  delete(userId: string, matchId: string) {
    this.net.hit(userId, 'call_summary');
    this.net.matchFor(userId, matchId);
    const job = this.activeJob(matchId);
    if (!job) throw new AppError('not_found', 'No call summary for this intro.');
    this.db.transaction(() => {
      this.db.prepare('DELETE FROM call_summaries WHERE job_id = ?').run(job.id);
      this.db.prepare('DELETE FROM call_transcripts WHERE job_id = ?').run(job.id);
      this.setStatus(job.id, job.status === 'done' || job.status === 'processing' ? 'deleted' : 'withdrawn');
    })();
    return { match_id: matchId, deleted: true, status: this.state(userId, matchId).status };
  }
}

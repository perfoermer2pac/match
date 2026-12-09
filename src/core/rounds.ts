import type { LlmProvider, PairScore, PersonCard } from '../llm/types.js';
import type { Frequency } from './schemas.js';
import { DAY, HOUR, newId, sha256 } from '../util.js';
import type { Network } from './network.js';

export interface RoundStats {
  round_id: string;
  provider: string;
  /** Seekers: people due for new proposals this round. */
  eligible: number;
  /** Everybody who can receive a proposal this round (due or not, quota left). */
  pool: number;
  shortlist_calls: number;
  scored_pairs: number;
  /** Pairs taken from the score cache instead of a new AI call. */
  cached_pairs: number;
  matches_created: number;
  below_threshold: number;
  errors: string[];
  /** Set when another round was still running: this call did nothing. */
  skipped?: 'round_in_progress';
}

/** A round older than this without finished_at is treated as crashed and no longer blocks new rounds. */
export const ROUND_LOCK_STALE_MS = 30 * 60_000;

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * AI texts are shown on the anonymous card, so names and social handles of both people
 * are removed even if the model echoes them (e.g. from an agent note).
 */
export function scrubIdentity(text: string, cards: PersonCard[]): string {
  const terms = new Set<string>();
  for (const c of cards) {
    const name = (c.name ?? '').trim();
    if (name.length >= 2) {
      terms.add(name);
      for (const part of name.split(/\s+/)) if (part.length >= 3) terms.add(part);
    }
    for (const l of c.social_links ?? []) {
      const h = l.handle_or_url.trim();
      if (h.length >= 3) terms.add(h);
    }
  }
  let out = text;
  for (const t of [...terms].sort((a, b) => b.length - a.length)) {
    out = out.replace(new RegExp(`(?<![\\p{L}\\p{N}_])${escapeRe(t)}(?![\\p{L}\\p{N}_])`, 'giu'), 'this person');
  }
  return out;
}

/** Hard filter on top of the AI: someone's exclusions match the other's role or company. */
export function excludes(a: PersonCard, b: PersonCard): boolean {
  const target = `${b.role} ${b.company ?? ''}`.toLowerCase();
  const company = (b.company ?? '').toLowerCase().trim();
  return a.exclusions.some((ex) => {
    const e = ex.toLowerCase().trim();
    return (e.length > 0 && target.includes(e)) || (company.length > 1 && e.includes(company));
  });
}

/**
 * One matching round. Call it from cron or with ROUND_INTERVAL_MINUTES.
 * 1. the pool is ALL active people with an approved profile and contacts (quota left, OK reputation); only the people who
 *    are due by their own frequency (no new proposal for a whole period) are SEEKERS and get new proposals;
 *    a not-due person can still be proposed to a due seeker while their own max_intros per period is not used up;
 * 2. for each, the AI shortlists from the pool (pre-selection);
 * 3. the AI scores each shortlisted pair in both directions (0..100); the final score is the smaller one,
 *    and a match is proposed only if it meets BOTH people's min_relevance (only_strong raises it to the strong threshold).
 * Only people with a human-approved profile and at least one contact take part.
 */
export async function runRound(net: Network, llm: LlmProvider): Promise<RoundStats> {
  const { db } = net;
  const now = net.clock();
  const roundId = newId('round');
  // Lock: the rounds row with finished_at = NULL is the lock. Check-and-insert in one IMMEDIATE
  // transaction, so a cron run and the in-process timer (even in two processes) cannot overlap.
  const acquired = db
    .transaction(() => {
      const running = db.prepare('SELECT id FROM rounds WHERE finished_at IS NULL AND started_at > ?').get(now - ROUND_LOCK_STALE_MS);
      if (running) return false;
      db.prepare('INSERT INTO rounds (id, started_at) VALUES (?, ?)').run(roundId, now);
      return true;
    })
    .immediate();
  if (!acquired) {
    return { round_id: '', provider: llm.name, eligible: 0, pool: 0, shortlist_calls: 0, scored_pairs: 0, cached_pairs: 0, matches_created: 0, below_threshold: 0, errors: [], skipped: 'round_in_progress' };
  }
  const stats: RoundStats = {
    round_id: roundId,
    provider: llm.name,
    eligible: 0,
    pool: 0,
    shortlist_calls: 0,
    scored_pairs: 0,
    cached_pairs: 0,
    matches_created: 0,
    below_threshold: 0,
    errors: [],
  };
  try {
    await roundBody(net, llm, roundId, now, stats);
  } catch (e) {
    stats.errors.push(`round: ${(e as Error).message}`);
  } finally {
    db.prepare('UPDATE rounds SET finished_at = ?, stats = ? WHERE id = ?').run(net.clock(), JSON.stringify(stats), roundId);
  }
  return stats;
}

async function roundBody(net: Network, llm: LlmProvider, roundId: string, now: number, stats: RoundStats): Promise<void> {
  const { db, config } = net;
  net.expireStale();
  const ttl = config.matching.scoreCacheDays * DAY;
  db.prepare('DELETE FROM pair_scores WHERE scored_at < ?').run(now - ttl);

  // Shared pool: ALL active people with a HUMAN-APPROVED profile and at least one contact to reveal,
  // whatever their schedule is. The schedule (frequency) only decides who is a SEEKER this round.
  const rows = db
    .prepare(
      `SELECT p.user_id, m.frequency, m.last_round_at, u.reputation
       FROM profiles p JOIN meeting_prefs m ON m.user_id = p.user_id JOIN users u ON u.id = p.user_id
       WHERE p.human_approved_at IS NOT NULL AND m.paused = 0 AND u.suspended_at IS NULL AND u.deleted_at IS NULL AND u.reputation >= ?
         AND EXISTS (SELECT 1 FROM contacts c WHERE c.user_id = p.user_id AND c.data <> '{}')
       ORDER BY COALESCE(m.last_round_at, 0) ASC, u.created_at ASC`,
    )
    .all(config.matching.minReputation) as { user_id: string; frequency: Frequency; last_round_at: number | null; reputation: number }[];

  const slack = HOUR;
  const isDue = (r: { frequency: Frequency; last_round_at: number | null }) =>
    r.frequency === 'only_strong' || r.last_round_at == null || now - r.last_round_at >= net.periodMs(r.frequency) - slack;

  // Quota: a person never gets more than max_intros proposals per period of THEIR frequency, as seeker or as pool member.
  const remaining = new Map<string, number>();
  const cards = new Map<string, PersonCard>();
  const fingerprints = new Map<string, string>();
  const reputation = new Map<string, number>();
  const dueSet = new Set<string>();
  for (const r of rows) {
    const q = net.remainingQuota(r.user_id);
    const c = net.card(r.user_id);
    if (q > 0 && c) {
      remaining.set(r.user_id, q);
      cards.set(r.user_id, c);
      fingerprints.set(r.user_id, sha256(JSON.stringify({ ...c, id: undefined })));
      reputation.set(r.user_id, r.reputation);
      if (isDue(r)) dueSet.add(r.user_id);
    }
  }
  const seekers = [...cards.keys()].filter((id) => dueSet.has(id));
  stats.eligible = seekers.length;
  stats.pool = cards.size;

  const cacheGet = db.prepare('SELECT fp_lo, fp_hi, provider, result FROM pair_scores WHERE user_lo = ? AND user_hi = ? AND scored_at >= ?');
  const cacheSet = db.prepare(
    `INSERT INTO pair_scores (user_lo, user_hi, fp_lo, fp_hi, provider, result, scored_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (user_lo, user_hi) DO UPDATE SET fp_lo = excluded.fp_lo, fp_hi = excluded.fp_hi, provider = excluded.provider, result = excluded.result, scored_at = excluded.scored_at`,
  );
  /** A score from an earlier round, if both profiles are unchanged, the provider is the same and it is not older than the TTL. */
  const cached = (x: string, y: string): PairScore | null => {
    const [lo, hi] = x < y ? [x, y] : [y, x];
    const r = cacheGet.get(lo, hi, now - ttl) as { fp_lo: string; fp_hi: string; provider: string; result: string } | undefined;
    if (!r || r.provider !== llm.name || r.fp_lo !== fingerprints.get(lo) || r.fp_hi !== fingerprints.get(hi)) return null;
    try {
      return JSON.parse(r.result) as PairScore;
    } catch {
      return null;
    }
  };

  const scored = new Set<string>();
  const gotProposal = new Set<string>();

  for (const seekerId of seekers) {
    if ((remaining.get(seekerId) ?? 0) <= 0) continue;
    const seeker = cards.get(seekerId)!;
    const pool = [...cards.keys()]
      .filter((id) => id !== seekerId && (remaining.get(id) ?? 0) > 0)
      .filter((id) => !scored.has([seekerId, id].sort().join('|')))
      .filter((id) => net.canPair(seekerId, id))
      .filter((id) => !excludes(seeker, cards.get(id)!) && !excludes(cards.get(id)!, seeker))
      // Pairs already scored below the threshold (profiles unchanged) are not offered to the AI again.
      .filter((id) => {
        const c = cached(seekerId, id);
        return !c || c.score >= Math.max(net.effectiveThreshold(seekerId), net.effectiveThreshold(id));
      })
      // Higher reputation gets exposure first; low reputation was already cut above.
      .sort((x, y) => (reputation.get(y) ?? 1) - (reputation.get(x) ?? 1))
      .slice(0, config.matching.poolCap)
      .map((id) => cards.get(id)!);
    if (pool.length === 0) continue;

    let shortlist: string[];
    try {
      stats.shortlist_calls++;
      shortlist = await llm.shortlist(seeker, pool, config.matching.shortlistSize);
    } catch (e) {
      stats.errors.push(`shortlist ${seekerId}: ${(e as Error).message}`);
      continue;
    }

    for (const otherId of shortlist) {
      if ((remaining.get(seekerId) ?? 0) <= 0) break;
      if ((remaining.get(otherId) ?? 0) <= 0) continue;
      const key = [seekerId, otherId].sort().join('|');
      if (scored.has(key)) continue;
      scored.add(key);
      const other = cards.get(otherId);
      if (!other) continue;
      try {
        let s = cached(seekerId, otherId);
        if (s) stats.cached_pairs++;
        else {
          s = await llm.scorePair(seeker, other);
          stats.scored_pairs++;
          const [lo, hi] = seekerId < otherId ? [seekerId, otherId] : [otherId, seekerId];
          cacheSet.run(lo, hi, fingerprints.get(lo)!, fingerprints.get(hi)!, llm.name, JSON.stringify(s), now);
        }
        const need = Math.max(net.effectiveThreshold(seekerId), net.effectiveThreshold(otherId));
        if (s.score < need) {
          stats.below_threshold++;
          continue;
        }
        const both = [seeker, other];
        const clean = { score: s.score, score_a: s.score_a, score_b: s.score_b, summary: scrubIdentity(s.summary, both), a_gets: scrubIdentity(s.a_gets, both), b_gets: scrubIdentity(s.b_gets, both) };
        net.createMatch(roundId, seekerId, otherId, clean, llm.name);
        stats.matches_created++;
        remaining.set(seekerId, (remaining.get(seekerId) ?? 1) - 1);
        remaining.set(otherId, (remaining.get(otherId) ?? 1) - 1);
        gotProposal.add(seekerId);
        gotProposal.add(otherId);
      } catch (e) {
        stats.errors.push(`score ${key}: ${(e as Error).message}`);
      }
    }
  }

  // The schedule restarts only for people who actually got a NEW proposal. Nothing found = still due next round.
  const mark = db.prepare('UPDATE meeting_prefs SET last_round_at = ? WHERE user_id = ?');
  for (const id of gotProposal) mark.run(now, id);
}

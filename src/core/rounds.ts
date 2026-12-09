import type { LlmProvider, PersonCard } from '../llm/types.js';
import { HOUR, newId } from '../util.js';
import type { Network } from './network.js';

export interface RoundStats {
  round_id: string;
  provider: string;
  eligible: number;
  shortlist_calls: number;
  scored_pairs: number;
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
 * 1. pick people who are due by their frequency, not paused, with quota left and OK reputation;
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
    return { round_id: '', provider: llm.name, eligible: 0, shortlist_calls: 0, scored_pairs: 0, matches_created: 0, below_threshold: 0, errors: [], skipped: 'round_in_progress' };
  }
  const stats: RoundStats = {
    round_id: roundId,
    provider: llm.name,
    eligible: 0,
    shortlist_calls: 0,
    scored_pairs: 0,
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

  // Shared pool: active people with a HUMAN-APPROVED profile and at least one contact to reveal.
  const rows = db
    .prepare(
      `SELECT p.user_id, m.frequency, m.last_round_at, u.reputation
       FROM profiles p JOIN meeting_prefs m ON m.user_id = p.user_id JOIN users u ON u.id = p.user_id
       WHERE p.human_approved_at IS NOT NULL AND m.paused = 0 AND u.suspended_at IS NULL AND u.deleted_at IS NULL AND u.reputation >= ?
         AND EXISTS (SELECT 1 FROM contacts c WHERE c.user_id = p.user_id AND c.data <> '{}')
       ORDER BY COALESCE(m.last_round_at, 0) ASC, u.created_at ASC`,
    )
    .all(config.matching.minReputation) as { user_id: string; frequency: string; last_round_at: number | null; reputation: number }[];

  const slack = HOUR;
  const due = rows.filter((r) => {
    if (r.frequency === 'only_strong' || r.last_round_at == null) return true;
    const period = r.frequency === 'weekly' ? 7 * 24 * HOUR : 30 * 24 * HOUR;
    return now - r.last_round_at >= period - slack;
  });

  const remaining = new Map<string, number>();
  const cards = new Map<string, PersonCard>();
  const reputation = new Map<string, number>();
  for (const r of due) {
    const q = net.remainingQuota(r.user_id);
    const c = net.card(r.user_id);
    if (q > 0 && c) {
      remaining.set(r.user_id, q);
      cards.set(r.user_id, c);
      reputation.set(r.user_id, r.reputation);
    }
  }
  const eligible = [...cards.keys()];
  stats.eligible = eligible.length;
  const scored = new Set<string>();

  for (const seekerId of eligible) {
    if ((remaining.get(seekerId) ?? 0) <= 0) continue;
    const seeker = cards.get(seekerId)!;
    const pool = eligible
      .filter((id) => id !== seekerId && (remaining.get(id) ?? 0) > 0)
      .filter((id) => !scored.has([seekerId, id].sort().join('|')))
      .filter((id) => net.canPair(seekerId, id))
      .filter((id) => !excludes(seeker, cards.get(id)!) && !excludes(cards.get(id)!, seeker))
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
        const s = await llm.scorePair(seeker, other);
        stats.scored_pairs++;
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
      } catch (e) {
        stats.errors.push(`score ${key}: ${(e as Error).message}`);
      }
    }
  }

  const mark = db.prepare('UPDATE meeting_prefs SET last_round_at = ? WHERE user_id = ?');
  for (const id of eligible) mark.run(now, id);
}

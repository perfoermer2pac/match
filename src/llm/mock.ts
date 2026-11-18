import type { LlmCallSink, LlmProvider, PairScore, PersonCard } from './types.js';

const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'about', 'our', 'your', 'who', 'that', 'this', 'are', 'can', 'all']);

function tokens(list: string[]): Set<string> {
  const out = new Set<string>();
  for (const s of list) {
    for (const w of s.toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (w.length >= 3 && !STOP.has(w)) out.add(w);
    }
  }
  return out;
}

function coverage(want: Set<string>, have: Set<string>): number {
  if (want.size === 0) return 0;
  let hit = 0;
  for (const w of want) if (have.has(w)) hit++;
  return hit / want.size;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let inter = 0;
  for (const w of a) if (b.has(w)) inter++;
  return inter / (a.size + b.size - inter);
}

/**
 * MOCK provider: deterministic word-overlap scoring, NO real AI.
 * Used in tests and local dev without an API key.
 * core = mean of: share of A's "seeks" words found in B's "offers",
 *                 share of B's "seeks" words found in A's "offers",
 *                 and (only if someone has an approved agent note) jaccard(note+topics of A, note+topics of B).
 * score = 0.8 * core + 0.2 * jaccard(topics); halved if languages differ.
 * The agent note has the same weight as offers and seeks.
 */
export class MockLlmProvider implements LlmProvider {
  readonly name = 'MOCK';
  readonly isMock = true;
  calls = { shortlist: 0, scorePair: 0 };
  onCall?: LlmCallSink;

  private log(kind: 'shortlist' | 'score'): void {
    this.onCall?.({ kind, provider: 'MOCK', model: 'MOCK', status: 'ok', latency_ms: 0, cost_usd: null });
  }

  score(a: PersonCard, b: PersonCard): number {
    const ab = coverage(tokens(a.seeks), tokens(b.offers));
    const ba = coverage(tokens(b.seeks), tokens(a.offers));
    const t = jaccard(tokens(a.topics), tokens(b.topics));
    const parts = [ab, ba];
    if (a.agent_note || b.agent_note) {
      parts.push(jaccard(tokens([a.agent_note ?? '', ...a.topics]), tokens([b.agent_note ?? '', ...b.topics])));
    }
    let s = 0.8 * (parts.reduce((x, y) => x + y, 0) / parts.length) + 0.2 * t;
    if (a.language.toLowerCase() !== b.language.toLowerCase()) s *= 0.5;
    return Math.round(s * 100) / 100;
  }

  async shortlist(seeker: PersonCard, pool: PersonCard[], k: number): Promise<string[]> {
    this.calls.shortlist++;
    this.log('shortlist');
    return pool
      .map((p) => ({ id: p.id, s: this.score(seeker, p) }))
      .filter((x) => x.s > 0)
      .sort((x, y) => y.s - x.s || x.id.localeCompare(y.id))
      .slice(0, k)
      .map((x) => x.id);
  }

  async scorePair(a: PersonCard, b: PersonCard): Promise<PairScore> {
    this.calls.scorePair++;
    this.log('score');
    return {
      score: this.score(a, b),
      summary: `[MOCK] Word overlap between what each of you seeks and offers (role: ${a.role} / ${b.role}).`,
      a_gets: `[MOCK] ${b.offers.join('; ')}`,
      b_gets: `[MOCK] ${a.offers.join('; ')}`,
    };
  }
}

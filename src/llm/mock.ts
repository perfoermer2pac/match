import { combineScores, type CallSummary, type LlmCallSink, type LlmProvider, type PairScore, type PersonCard } from './types.js';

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
 * Used in tests and local dev without an API key. Scores are integers 0..100.
 * Directional score "what A gets from B" = 0.8 * mean(share of A's "seeks" words found in B's "offers",
 *   and, only if someone has an approved agent note, jaccard(note+topics of A, note+topics of B))
 *   + 0.2 * jaccard(topics); halved if languages differ.
 * Final score = the smaller of the two directional scores (one-sided fits do not pass).
 * The agent note has the same weight as offers and seeks.
 */
export class MockLlmProvider implements LlmProvider {
  readonly name = 'MOCK';
  readonly isMock = true;
  calls = { shortlist: 0, scorePair: 0, summarizeCall: 0 };
  onCall?: LlmCallSink;

  private log(kind: 'shortlist' | 'score' | 'call_summary'): void {
    this.onCall?.({ kind, provider: 'MOCK', model: 'MOCK', status: 'ok', latency_ms: 0, cost_usd: null });
  }

  /** 0..100: how valuable `b` is for `a`. */
  directional(a: PersonCard, b: PersonCard): number {
    const parts = [coverage(tokens(a.seeks), tokens(b.offers))];
    if (a.agent_note || b.agent_note) {
      parts.push(jaccard(tokens([a.agent_note ?? '', ...a.topics]), tokens([b.agent_note ?? '', ...b.topics])));
    }
    let s = 0.8 * (parts.reduce((x, y) => x + y, 0) / parts.length) + 0.2 * jaccard(tokens(a.topics), tokens(b.topics));
    if (a.language.toLowerCase() !== b.language.toLowerCase()) s *= 0.5;
    return Math.round(s * 100);
  }

  score(a: PersonCard, b: PersonCard): number {
    return combineScores(this.directional(a, b), this.directional(b, a));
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
    const score_a = this.directional(a, b);
    const score_b = this.directional(b, a);
    return {
      score: combineScores(score_a, score_b),
      score_a,
      score_b,
      summary: `[MOCK] Word overlap between what each of you seeks and offers (role: ${a.role} / ${b.role}).`,
      a_gets: `[MOCK] ${b.offers.join('; ')}`,
      b_gets: `[MOCK] ${a.offers.join('; ')}`,
    };
  }

  /** MOCK summary: first sentences of the transcript, NOT a real AI summary. */
  async summarizeCall(transcript: string): Promise<CallSummary> {
    this.calls.summarizeCall++;
    this.log('call_summary');
    const sentences = transcript
      .split(/(?<=[.!?])\s+|\n+/)
      .map((x) => x.trim())
      .filter((x) => x.length > 3);
    const pick = (re: RegExp) => sentences.filter((x) => re.test(x)).slice(0, 5).map((x) => `[MOCK] ${x.slice(0, 200)}`);
    return {
      summary: `[MOCK] ${sentences.slice(0, 2).join(' ').slice(0, 400) || 'Empty transcript.'}`,
      key_points: sentences.slice(0, 3).map((x) => `[MOCK] ${x.slice(0, 200)}`),
      agreements: pick(/\b(agree|agreed|deal|договорил|соглас)/i),
      next_steps: pick(/\b(will|next|send|follow up|пришлю|отправлю|созвонимся|следующ)/i),
    };
  }
}

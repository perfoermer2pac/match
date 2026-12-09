/**
 * Everything about a person except contacts. The AI matcher sees all of it except `name`
 * (kept only to scrub it from AI texts). Other agents see name and social links only after both confirm.
 */
export interface PersonCard {
  id: string;
  name?: string | null;
  role: string;
  company?: string | null;
  offers: string[];
  seeks: string[];
  /** Approved agent note: a first-class field on par with offers and seeks. */
  agent_note?: string | null;
  topics: string[];
  language: string;
  timezone: string;
  past_jobs: string[];
  exclusions: string[];
  social_links?: { network: string; handle_or_url: string }[];
}

export interface PairScore {
  /** 0..100 integer: the final score = the smaller of the two directional scores. */
  score: number;
  /** 0..100: how valuable B is for A (what A gets). */
  score_a: number;
  /** 0..100: how valuable A is for B (what B gets). */
  score_b: number;
  /** One or two sentences: why these two should talk. */
  summary: string;
  /** What person A gets from B. */
  a_gets: string;
  /** What person B gets from A. */
  b_gets: string;
}

/** Optional call summary (TZ 5.7). The same text goes to both people. */
export interface CallSummary {
  summary: string;
  key_points: string[];
  agreements: string[];
  next_steps: string[];
}

/** One LLM call (one HTTP attempt). No prompts, no keys: safe to store and show in the admin panel. */
export interface LlmCallRecord {
  kind: 'shortlist' | 'score' | 'call_summary';
  provider: string;
  model: string;
  status: 'ok' | 'error';
  latency_ms: number;
  prompt_tokens?: number | null;
  completion_tokens?: number | null;
  total_tokens?: number | null;
  /** USD as reported by the provider (OpenRouter returns usage.cost). null = unknown. */
  cost_usd?: number | null;
  error?: string | null;
}
export type LlmCallSink = (r: LlmCallRecord) => void;

export interface LlmProvider {
  readonly name: string;
  readonly isMock: boolean;
  /** Set by the app to log every call (usage, latency, errors). */
  onCall?: LlmCallSink;
  /** AI pre-selection: ids of up to k most promising people from the pool for the seeker. */
  shortlist(seeker: PersonCard, pool: PersonCard[], k: number): Promise<string[]>;
  /** AI pairwise relevance scoring. */
  scorePair(a: PersonCard, b: PersonCard): Promise<PairScore>;
  /** Summary of a call transcript the two people agreed to process. */
  summarizeCall(transcript: string): Promise<CallSummary>;
}

/** Clamps to an integer 0..100. A value in 0..1 with a fraction is read as the legacy scale. */
export function clampScore(v: unknown): number {
  let n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return 0;
  if (n > 0 && n < 1) n = n * 100;
  return Math.round(Math.min(100, Math.max(0, n)));
}

/** Final pair score: the smaller directional score, so a one-sided fit does not pass. */
export function combineScores(scoreA: number, scoreB: number): number {
  return Math.min(clampScore(scoreA), clampScore(scoreB));
}

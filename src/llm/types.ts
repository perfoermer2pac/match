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
  /** 0..1, how valuable this intro is for BOTH sides. */
  score: number;
  /** One or two sentences: why these two should talk. */
  summary: string;
  /** What person A gets from B. */
  a_gets: string;
  /** What person B gets from A. */
  b_gets: string;
}

/** One LLM call (one HTTP attempt). No prompts, no keys: safe to store and show in the admin panel. */
export interface LlmCallRecord {
  kind: 'shortlist' | 'score';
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
}

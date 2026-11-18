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

export interface LlmProvider {
  readonly name: string;
  readonly isMock: boolean;
  /** AI pre-selection: ids of up to k most promising people from the pool for the seeker. */
  shortlist(seeker: PersonCard, pool: PersonCard[], k: number): Promise<string[]>;
  /** AI pairwise relevance scoring. */
  scorePair(a: PersonCard, b: PersonCard): Promise<PairScore>;
}

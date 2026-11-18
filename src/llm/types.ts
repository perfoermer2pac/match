/** Anonymized person card. This is all the AI ever sees: no name, email or contacts. */
export interface PersonCard {
  id: string;
  role: string;
  company?: string | null;
  offers: string[];
  seeks: string[];
  topics: string[];
  language: string;
  timezone: string;
  past_jobs: string[];
  exclusions: string[];
  agent_note?: string | null;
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

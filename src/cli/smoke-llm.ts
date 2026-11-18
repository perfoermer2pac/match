// Live smoke test of AI scoring against the configured real LLM. Prints scores, never the key.
import { loadConfig } from '../config.js';
import { OpenAICompatibleProvider } from '../llm/openai.js';
import type { PersonCard } from '../llm/types.js';

const cfg = loadConfig();
if (!cfg.llm.apiKey) {
  console.log('No LLM key in env, live smoke skipped.');
  process.exit(0);
}
const llm = new OpenAICompatibleProvider({ apiKey: cfg.llm.apiKey, baseUrl: cfg.llm.baseUrl, model: cfg.llm.model });
const base = { past_jobs: [], exclusions: [], language: 'en', timezone: 'Europe/Berlin' };
const founder: PersonCard = { ...base, id: 'a', role: 'Founder of a DeFi analytics startup', offers: ['On-chain analytics expertise', 'Intros to DeFi protocol teams'], seeks: ['First B2B customers among crypto funds', 'Growth marketer for X/Twitter'], topics: ['defi', 'analytics', 'climbing'] };
const marketer: PersonCard = { ...base, id: 'b', role: 'Growth marketer for crypto projects on X', offers: ['Growth on X/Twitter for crypto products', 'Network of crypto fund partners'], seeks: ['Data-driven crypto products to promote', 'On-chain analytics for case studies'], topics: ['crypto', 'marketing', 'climbing'] };
const baker: PersonCard = { ...base, id: 'c', role: 'Owner of a sourdough bakery', offers: ['Bread workshops'], seeks: ['Local flour suppliers'], topics: ['baking'] };

const t0 = Date.now();
try {
  const strong = await llm.scorePair(founder, marketer);
  const weak = await llm.scorePair(founder, baker);
  const short = await llm.shortlist(founder, [baker, marketer], 1);
  console.log(JSON.stringify({ model: cfg.llm.model, base_url: cfg.llm.baseUrl, strong, weak, shortlist_for_founder: short, ms: Date.now() - t0 }, null, 2));
  const pass = strong.score > weak.score && short[0] === 'b';
  console.log(pass ? 'SMOKE PASS' : 'SMOKE FAIL');
  process.exit(pass ? 0 : 1);
} catch (e) {
  console.log(`SMOKE ERROR: ${(e as Error).message}`);
  process.exit(2);
}

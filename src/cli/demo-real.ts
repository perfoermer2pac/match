// Small real-AI matching run on 6 clearly labeled TEST profiles, in an in-memory DB.
// Uses the configured LLM (GLM 5.2 on OpenRouter by default). LLM_PROVIDER=mock for a dry run.
// min_relevance is 0 here so every pair the AI scored is shown with its score and explanation.
import { createApp } from '../app.js';
import { issueToken, upsertUserForIdentity } from '../auth/tokens.js';
import { openDb } from '../db.js';

const app = createApp({ db: openDb(':memory:') });
console.log(`[demo] LLM: ${app.llm.name}${app.llm.isMock ? ' (MOCK)' : ''}. All profiles below are TEST data.`);

const people = [
  {
    name: 'TEST Anna', role: 'Founder of a DeFi analytics startup', company: 'TEST Chainlens',
    offers: ['On-chain analytics and dashboards for funds', 'Intros to DeFi protocol teams'],
    seeks: ['First B2B customers among crypto funds', 'Growth marketer who knows crypto X/Twitter'],
    topics: ['defi', 'analytics', 'bouldering'], language: 'en', timezone: 'Europe/Berlin', past_jobs: ['Quant at a market maker'],
    note: 'Anna spent five years as a quant before going all-in on DeFi data. She boulders three times a week, reads sci-fi on flights and gets genuinely excited about clean data pipelines. Prefers short calls with a clear agenda and hates vague pitches.',
  },
  {
    name: 'TEST Marco', role: 'Growth marketer for crypto projects on X', company: 'TEST Loudnode',
    offers: ['Growth on X/Twitter for crypto products', 'Network of crypto fund partners'],
    seeks: ['Data-driven crypto products to promote', 'Analytics for marketing case studies'],
    topics: ['crypto', 'marketing', 'bouldering'], language: 'en', timezone: 'Europe/Lisbon', past_jobs: ['Head of growth at a wallet app'],
    note: 'Marco grew a wallet app from zero to a large X audience and now runs a small growth studio. He climbs on weekends, makes his own coffee roasts and loves debating attribution models. Friendly, fast, a bit of a perfectionist about copy.',
  },
  {
    name: 'TEST Priya', role: 'Partner at an early-stage crypto fund', company: 'TEST Northstar Ventures',
    offers: ['Pre-seed and seed investment in crypto infrastructure', 'Portfolio intros and fundraising advice'],
    seeks: ['Strong technical founders in DeFi infrastructure', 'Better on-chain data for due diligence'],
    topics: ['venture', 'defi', 'running'], language: 'en', timezone: 'Europe/London', past_jobs: ['Engineer at a payments company'],
    note: 'Priya was a payments engineer before moving to venture, so she reads code during diligence. Marathon runner, amateur jazz pianist, mother of two. She likes founders who show numbers early and is allergic to buzzword decks.',
  },
  {
    name: 'TEST Lena', role: 'Owner of an e-commerce brand of handmade ceramics', company: 'TEST Clayform',
    offers: ['Experience scaling a DTC brand on Instagram', 'Supplier contacts in Portugal'],
    seeks: ['Help with paid ads on Meta', 'A logistics partner for EU shipping'],
    topics: ['ecommerce', 'ceramics', 'yoga'], language: 'en', timezone: 'Europe/Lisbon', past_jobs: ['Brand manager at a cosmetics company'],
    note: 'Lena turned a pottery hobby into a brand that ships across Europe. She teaches a weekend wheel-throwing class, practices yoga daily and collects vintage Portuguese tiles. Warm, practical, wants concrete advice rather than theory.',
  },
  {
    name: 'TEST Omar', role: 'Performance marketing consultant for DTC brands', company: 'TEST Adlift',
    offers: ['Meta and TikTok paid ads setup and audits', 'Creative testing frameworks'],
    seeks: ['DTC brands with real products to scale', 'Fintech clients for paid acquisition'],
    topics: ['ecommerce', 'ads', 'football'], language: 'en', timezone: 'Europe/Madrid', past_jobs: ['Paid social lead at an agency'],
    note: 'Omar ran paid social at an agency for six years before going independent. He plays five-a-side football twice a week, follows La Liga obsessively and cooks huge family dinners on Sundays. Direct, numbers-first, honest when a product is not ready for ads.',
  },
  {
    name: 'TEST Ivan', role: 'Backend engineer looking to join an early fintech startup', company: 'TEST (between jobs)',
    offers: ['Backend and payments engineering in Go and Postgres', 'Code reviews and architecture help'],
    seeks: ['Early-stage fintech or crypto startup hiring engineers', 'A technical co-founder role'],
    topics: ['fintech', 'golang', 'chess'], language: 'ru', timezone: 'Asia/Yerevan', past_jobs: ['Senior engineer at a neobank'],
    note: 'Ivan built core payment flows at a neobank and wants to be early at something new. Plays blitz chess online every evening, hikes in the Armenian mountains and is learning to sail. Calm, thorough, asks a lot of questions before committing.',
  },
];

const now = app.clock();
for (const p of people) {
  const email = `${p.name.toLowerCase().replace(/\W+/g, '.')}@test.invalid`;
  const { userId } = upsertUserForIdentity(app.db, { provider: 'email', providerUserId: email, email, emailVerified: true }, now);
  issueToken(app.db, userId, now);
  app.net.setProfile(userId, { ...p, social_links: [], exclusions: [] });
  app.net.setPrefs(userId, { min_relevance: 0, max_intros: 5 });
  const n = app.net.proposeNote(userId, p.note);
  app.net.decideNote(userId, n.note_id, true);
}

const t0 = Date.now();
const stats = await app.runRound();
const nameOf = (id: string) => app.net.getProfile(id)!.name;
const rows = app.db.prepare('SELECT * FROM matches ORDER BY ai_score DESC').all() as any[];
for (const m of rows) {
  console.log(`\n${m.ai_score.toFixed(2)}  ${nameOf(m.user_a)} <> ${nameOf(m.user_b)}`);
  console.log(`  why:    ${m.ai_summary}`);
  console.log(`  A gets: ${m.gets_a}`);
  console.log(`  B gets: ${m.gets_b}`);
}
console.log(`\n${JSON.stringify({ ...stats, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2)}`);
app.close();

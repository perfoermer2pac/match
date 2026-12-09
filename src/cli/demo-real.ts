// Small real-AI matching run on 6 clearly labeled TEST profiles, in an in-memory DB.
// Uses the configured LLM (GLM 5.3 on OpenRouter by default). LLM_PROVIDER=mock for a dry run.
// min_relevance is 0 here so every pair the AI scored is shown with its score and explanation.
import { createApp } from '../app.js';
import { issueToken, upsertUserForIdentity } from '../auth/tokens.js';
import { openDb } from '../db.js';
import { TEST_PROFILES } from '../dev/test-profiles.js';

const app = createApp({ db: openDb(':memory:') });
console.log(`[demo] LLM: ${app.llm.name}${app.llm.isMock ? ' (MOCK)' : ''}. All profiles below are TEST data.`);

const people = TEST_PROFILES;

const now = app.clock();
for (const p of people) {
  const email = `${p.name.toLowerCase().replace(/\W+/g, '.')}@test.invalid`;
  const { userId } = upsertUserForIdentity(app.db, { provider: 'email', providerUserId: email, email, emailVerified: true }, now);
  issueToken(app.db, userId, now);
  const draft = app.net.proposeProfile(userId, { ...p, social_links: [], exclusions: [] });
  app.net.decideProfile(userId, draft.version, true, 'agent'); // SIMULATED human approval
  app.net.setContacts(userId, { email });
  app.net.setPrefs(userId, { min_relevance: 0, max_intros: 5 });
  const n = app.net.proposeNote(userId, p.note);
  app.net.decideNote(userId, n.note_id, true);
}

const t0 = Date.now();
const stats = await app.runRound();
const nameOf = (id: string) => app.net.getProfile(id)!.name;
const rows = app.db.prepare('SELECT * FROM matches ORDER BY ai_score DESC').all() as any[];
for (const m of rows) {
  console.log(`\n${m.ai_score}/100 (A ${m.score_a}, B ${m.score_b})  ${nameOf(m.user_a)} <> ${nameOf(m.user_b)}`);
  console.log(`  why:    ${m.ai_summary}`);
  console.log(`  A gets: ${m.gets_a}`);
  console.log(`  B gets: ${m.gets_b}`);
}
console.log(`\n${JSON.stringify({ ...stats, seconds: Math.round((Date.now() - t0) / 1000) }, null, 2)}`);
app.close();

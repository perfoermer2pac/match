// DEV ONLY: fills the configured database with clearly labeled TEST data for the admin panel.
// Uses the real LLM if a key is configured (LLM_PROVIDER=mock to force MOCK), then SIMULATES
// agent/human decisions, feedback, one report and one block. Refuses to run with NODE_ENV=production.
import { createApp } from '../app.js';
import { issueToken, upsertUserForIdentity } from '../auth/tokens.js';
import { EXTRA_TEST_PROFILES, TEST_PROFILES, type TestProfile } from '../dev/test-profiles.js';

if (process.env.NODE_ENV === 'production' && !process.argv.includes('--force')) {
  console.error('seed:demo refuses to run with NODE_ENV=production');
  process.exit(1);
}

const app = createApp();
const { net } = app;
console.log(`[seed] DB: ${app.config.databasePath}`);
console.log(`[seed] LLM: ${app.llm.name}${app.llm.isMock ? ' (MOCK)' : ''}. All data is TEST data; decisions after the round are SIMULATED.`);

function addUser(p: TestProfile): string {
  const email = `${p.name.toLowerCase().replace(/\W+/g, '.')}@test.invalid`;
  const { userId } = upsertUserForIdentity(app.db, { provider: 'email', providerUserId: email, email, emailVerified: true }, app.clock());
  issueToken(app.db, userId, app.clock());
  const draft = net.proposeProfile(userId, { ...p, social_links: [{ network: 'x', handle_or_url: `@${p.name.split(' ')[1].toLowerCase()}_test` }], exclusions: [] });
  net.decideProfile(userId, draft.version, true, 'agent'); // SIMULATED human approval
  net.setContacts(userId, { email, telegram: `@${p.name.split(' ')[1].toLowerCase()}_test` });
  return userId;
}

// MOCK word overlap gives much lower numbers than the real AI, so the demo uses softer thresholds there.
const mockScale = app.llm.isMock ? 0.15 : 1;
const ids = new Map<string, string>();
for (const p of TEST_PROFILES) {
  const id = addUser(p);
  ids.set(p.name, id);
  net.setPrefs(id, { min_relevance: Math.round(50 * mockScale), max_intros: 4 });
  net.decideNote(id, net.proposeNote(id, p.note).note_id, true);
}
for (const p of EXTRA_TEST_PROFILES) {
  const id = addUser(p);
  ids.set(p.name, id);
  net.setPrefs(id, { min_relevance: Math.round(60 * mockScale), max_intros: 3, auto_approve: p.state === 'auto_approve', paused: p.state === 'paused' });
  const n = net.proposeNote(id, p.note);
  if (p.state !== 'pending_note') net.decideNote(id, n.note_id, true);
}
// one account that logged in but never filled a profile
upsertUserForIdentity(app.db, { provider: 'email', providerUserId: 'test.no.profile@test.invalid', email: 'test.no.profile@test.invalid', emailVerified: true }, app.clock());

// one TEST account whose agent drafted a profile that still waits for the human, with a soft flag (a link in a public field)
{
  const email = 'test.draft.waiting@test.invalid';
  const { userId } = upsertUserForIdentity(app.db, { provider: 'email', providerUserId: email, email, emailVerified: true }, app.clock());
  net.proposeProfile(userId, {
    name: 'Test Draft Waiting',
    role: 'Freelance designer (TEST)',
    offers: ['brand design, see https://example.org/portfolio'],
    seeks: ['early-stage clients'],
    topics: ['design'],
    language: 'en',
    timezone: 'Europe/Berlin',
    social_links: [],
    exclusions: [],
  });
}

const stats = await app.runRound();
console.log('[seed] round:', JSON.stringify(stats));

// SIMULATED decisions, deterministic by score.
const rows = app.db.prepare(`SELECT id, user_a, user_b, ai_score FROM matches WHERE status = 'proposed' ORDER BY ai_score DESC`).all() as any[];
rows.forEach((m, i) => {
  const by = (u: string) => (net.getPrefs(u).auto_approve ? 'agent' : 'human');
  if (m.ai_score >= 70 * mockScale) {
    net.evaluate(m.user_a, m.id, 'yes', 'SIMULATED: strong fit', by(m.user_a));
    const r = net.evaluate(m.user_b, m.id, 'yes', 'SIMULATED: strong fit', by(m.user_b));
    if (r.status === 'mutual' || r.status === 'confirmed') {
      if (i % 3 !== 2) {
        for (const u of [m.user_a, m.user_b]) if (!net.getPrefs(u).auto_approve) net.confirmIntro(u, m.id, 'yes', 'human');
      }
    }
  } else if (m.ai_score >= 45 * mockScale) {
    net.evaluate(m.user_a, m.id, 'yes', 'SIMULATED: worth a try', by(m.user_a));
    if (i % 2 === 0) net.evaluate(m.user_b, m.id, 'no', 'SIMULATED: not a priority now', by(m.user_b));
  }
});
const confirmed = app.db.prepare(`SELECT id, user_a, user_b FROM matches WHERE status = 'confirmed' ORDER BY ai_score DESC`).all() as any[];
confirmed.forEach((m, i) => {
  net.getContacts(m.user_a, m.id);
  if (i % 2 === 0) net.getContacts(m.user_b, m.id);
  net.feedback(m.user_a, m.id, i === confirmed.length - 1 && i > 0 ? 'no_show' : 'useful', 'SIMULATED feedback');
  if (i === 1) net.feedback(m.user_b, m.id, 'not_useful', 'SIMULATED feedback');
});
const open = app.db.prepare(`SELECT id, user_a FROM matches WHERE status IN ('proposed', 'mutual') ORDER BY ai_score ASC`).all() as any[];
if (open[0]) net.report(open[0].user_a, open[0].id, 'SIMULATED report: pitched a paid service in the first message');
if (open[1]) net.block(open[1].user_a, open[1].id);

console.log('[seed] done:', JSON.stringify(app.db.prepare('SELECT status, COUNT(*) AS c FROM matches GROUP BY status').all()));
app.close();

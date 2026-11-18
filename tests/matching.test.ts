import { describe, expect, it } from 'vitest';
import { excludes } from '../src/core/rounds.js';
import { DAY, HOUR } from '../src/util.js';
import { makeApp, person } from './helpers.js';

describe('MOCK scorer sanity (so the thresholds below mean something)', () => {
  it('gives the expected scores', () => {
    const app = makeApp();
    const card = (o: any) => ({ id: 'x', role: 'r', offers: [], seeks: [], topics: [], language: 'en', timezone: 'UTC', past_jobs: [], exclusions: [], ...o });
    const alice = card({ seeks: ['investors for defi'], offers: ['defi growth traffic'], topics: ['crypto', 'climbing'] });
    const bob = card({ seeks: ['defi growth traffic'], offers: ['investors for defi'], topics: ['crypto', 'climbing'] });
    const dave = card({ seeks: ['investors for defi'], offers: ['defi growth traffic for startups'], topics: ['crypto', 'climbing'] });
    expect(app.mock.score(alice, bob)).toBe(1);
    expect(app.mock.score(alice, dave)).toBe(0.6);
    expect(app.mock.score(alice, { ...bob, language: 'ru' })).toBe(0.5);
  });
});

describe('min_relevance (strictness) applies to BOTH sides', () => {
  it('creates a 0.6 match when both thresholds are 0.5', async () => {
    const app = makeApp();
    await person(app, 'alice', { min_relevance: 0.5 });
    await person(app, 'dave', { min_relevance: 0.5 });
    const s = await app.runRound();
    expect(s.matches_created).toBe(1);
    expect(s.provider).toBe('MOCK');
  });

  it('drops the same 0.6 match when only the other side wants >= 0.7', async () => {
    const app = makeApp();
    const a = await person(app, 'alice', { min_relevance: 0.5 });
    await person(app, 'dave', { min_relevance: 0.7 });
    const s = await app.runRound();
    expect(s.matches_created).toBe(0);
    expect(s.below_threshold).toBe(1);
    expect(app.net.getCandidates(a.userId)).toEqual([]);
  });

  it('a 0.9 person still gets a 1.0 match; raising the bar later hides an existing candidate', async () => {
    const app = makeApp();
    const a = await person(app, 'alice', { min_relevance: 0.9 });
    const b = await person(app, 'bob', { min_relevance: 0.5 });
    expect((await app.runRound()).matches_created).toBe(1);
    expect(app.net.getCandidates(a.userId)).toHaveLength(1);
    app.net.db.prepare('UPDATE matches SET ai_score = 0.8').run();
    expect(app.net.getCandidates(a.userId)).toHaveLength(0);
    expect(app.net.getCandidates(b.userId)).toHaveLength(0); // alice's bar blocks it for bob too
  });

  it('only_strong raises the effective threshold to 0.85', async () => {
    const app = makeApp();
    const a = await person(app, 'alice', { frequency: 'only_strong', min_relevance: 0.5, max_intros: 5 });
    await person(app, 'dave', { min_relevance: 0.5 });
    await person(app, 'bob', { min_relevance: 0.5 });
    expect(app.net.effectiveThreshold(a.userId)).toBe(0.85);
    await app.runRound();
    const c = app.net.getCandidates(a.userId);
    expect(c).toHaveLength(1);
    expect(c[0].relevance).toBe(1);
  });
});

describe('candidate cards, evaluation and confirmation', () => {
  it('candidates are anonymized and contacts stay hidden until both humans confirm', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    const b = await person(app, 'bob', {}, { role: 'Angel investor', company: 'Acme Capital', seeks: ['defi growth traffic'], offers: ['investors for defi'], topics: ['crypto', 'climbing'] });
    await app.runRound();
    const [cand] = app.net.getCandidates(a.userId);
    const text = JSON.stringify(cand);
    expect(text).not.toMatch(/Bob|bob_tg|@bob|example\.com/); // no name, social links or contacts
    expect(cand.candidate!.company).toBe('Acme Capital'); // company is shown
    expect(cand.candidate!.offers).toEqual(['investors for defi']);
    expect(cand.you_get).toContain('investors');

    expect(() => app.net.getContacts(a.userId, cand.match_id)).toThrow(/only after both/);
    expect(app.net.evaluate(a.userId, cand.match_id, 'yes', 'good fit').status).toBe('waiting_for_other_agent');
    expect(app.net.getIntros(a.userId)).toEqual([]);
    expect(app.net.evaluate(b.userId, cand.match_id, 'yes', 'good fit').status).toBe('mutual');

    const [introA] = app.net.getIntros(a.userId);
    expect(introA.needs_your_confirmation).toBe(true);
    expect(introA.intro_text).toContain('You get:');
    expect(JSON.stringify(introA)).not.toMatch(/bob_tg|@bob/);

    expect(app.net.confirmIntro(a.userId, cand.match_id, 'yes').status).toBe('waiting_for_other_side');
    expect(() => app.net.getContacts(a.userId, cand.match_id)).toThrow(/only after both/);
    expect(app.net.confirmIntro(b.userId, cand.match_id, 'yes').status).toBe('confirmed');

    const contacts = app.net.getContacts(a.userId, cand.match_id);
    expect(contacts).toMatchObject({ name: 'Bob', company: 'Acme Capital', contacts: { telegram: '@bob_tg' } });
    expect(contacts.contacts).not.toHaveProperty('email'); // only what bob chose to share
    expect(app.net.getContacts(b.userId, cand.match_id).name).toBe('Alice');

    // a third person cannot read it
    const c = await person(app, 'carol');
    expect(() => app.net.getContacts(c.userId, cand.match_id)).toThrow(/not found/);
  });

  it('auto_approve confirms for that side; both auto -> confirmed right after evaluation', async () => {
    const app = makeApp();
    const a = await person(app, 'alice', { auto_approve: true });
    const b = await person(app, 'bob');
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.net.evaluate(a.userId, m.match_id, 'yes', '');
    app.net.evaluate(b.userId, m.match_id, 'yes', '');
    expect(app.net.getIntros(a.userId)[0]).toMatchObject({ your_confirmation: 'yes', needs_your_confirmation: false, status: 'mutual' });
    expect(app.net.getIntros(b.userId)[0].needs_your_confirmation).toBe(true);
    expect(app.net.confirmIntro(b.userId, m.match_id, 'yes').status).toBe('confirmed');

    const app2 = makeApp();
    const x = await person(app2, 'alice', { auto_approve: true });
    const y = await person(app2, 'bob', { auto_approve: true });
    await app2.runRound();
    const [m2] = app2.net.getCandidates(x.userId);
    app2.net.evaluate(x.userId, m2.match_id, 'yes', '');
    expect(app2.net.evaluate(y.userId, m2.match_id, 'yes', '').status).toBe('confirmed');
    expect(app2.net.getContacts(x.userId, m2.match_id).name).toBe('Bob');
  });

  it('the rejected side never learns who or why', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    const b = await person(app, 'bob');
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.net.evaluate(a.userId, m.match_id, 'yes', '');
    expect(app.net.evaluate(b.userId, m.match_id, 'no', 'too salesy').status).toBe('closed');
    const seen = JSON.stringify([app.net.getCandidates(a.userId), app.net.getIntros(a.userId)]);
    expect(seen).not.toContain('too salesy');
    expect(seen).toBe('[[],[]]');
    expect(() => app.net.getContacts(a.userId, m.match_id)).toThrow();
    // human decline at confirm stage: same
    const app2 = makeApp();
    const x = await person(app2, 'alice');
    const y = await person(app2, 'bob');
    await app2.runRound();
    const [m2] = app2.net.getCandidates(x.userId);
    app2.net.evaluate(x.userId, m2.match_id, 'yes', '');
    app2.net.evaluate(y.userId, m2.match_id, 'yes', '');
    app2.net.confirmIntro(x.userId, m2.match_id, 'yes');
    expect(app2.net.confirmIntro(y.userId, m2.match_id, 'no').status).toBe('closed');
    expect(app2.net.getIntros(x.userId)).toEqual([]);
  });

  it('cannot evaluate twice', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    await person(app, 'bob');
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.net.evaluate(a.userId, m.match_id, 'yes', '');
    expect(() => app.net.evaluate(a.userId, m.match_id, 'no', '')).toThrow(/already/);
  });
});

describe('expiry (72h)', () => {
  it('expires unevaluated candidates and unconfirmed intros', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    const b = await person(app, 'bob');
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.advance(71 * HOUR);
    expect(app.net.getCandidates(a.userId)).toHaveLength(1);
    app.advance(2 * HOUR);
    expect(app.net.getCandidates(a.userId)).toHaveLength(0);
    expect(() => app.net.evaluate(a.userId, m.match_id, 'yes', '')).toThrow(/no longer open/);

    // mutual intros get a fresh 72h window, then expire
    const app2 = makeApp();
    const x = await person(app2, 'alice');
    const y = await person(app2, 'bob');
    await app2.runRound();
    const [m2] = app2.net.getCandidates(x.userId);
    app2.advance(70 * HOUR);
    app2.net.evaluate(x.userId, m2.match_id, 'yes', '');
    app2.net.evaluate(y.userId, m2.match_id, 'yes', '');
    app2.advance(70 * HOUR);
    expect(app2.net.getIntros(x.userId)).toHaveLength(1);
    app2.advance(3 * HOUR);
    expect(app2.net.getIntros(x.userId)).toHaveLength(0);
    expect(() => app2.net.confirmIntro(x.userId, m2.match_id, 'yes')).toThrow(/not waiting/);
    void b;
  });
});

describe('block, report, feedback, reputation', () => {
  async function confirmedPair() {
    const app = makeApp();
    const a = await person(app, 'alice', { auto_approve: true });
    const b = await person(app, 'bob', { auto_approve: true });
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.net.evaluate(a.userId, m.match_id, 'yes', '');
    app.net.evaluate(b.userId, m.match_id, 'yes', '');
    return { app, a, b, matchId: m.match_id };
  }

  it('block closes the match and hides contacts', async () => {
    const { app, a, b, matchId } = await confirmedPair();
    expect(app.net.getContacts(b.userId, matchId).name).toBe('Alice');
    app.net.block(a.userId, matchId);
    expect(app.net.isBlockedEitherWay(a.userId, b.userId)).toBe(true);
    expect(() => app.net.getContacts(b.userId, matchId)).toThrow();
    expect(app.net.getIntros(b.userId)).toEqual([]);
  });

  it('report lowers reputation once, blocks, and low reputation drops out of rounds', async () => {
    const { app, a, b, matchId } = await confirmedPair();
    app.net.report(a.userId, matchId, 'spam pitch');
    app.net.report(a.userId, matchId, 'spam pitch again');
    expect(app.net.reputation(b.userId)).toBeCloseTo(0.8);
    expect(app.net.isBlockedEitherWay(a.userId, b.userId)).toBe(true);

    app.net.db.prepare('UPDATE users SET reputation = 0.3 WHERE id = ?').run(b.userId);
    await person(app, 'dave');
    app.advance(8 * DAY);
    const s = await app.runRound();
    expect(s.eligible).toBe(2); // alice + dave, bob is below MATCH_MIN_REPUTATION
  });

  it('feedback adjusts the other side reputation, only once, only for confirmed intros', async () => {
    const { app, a, b, matchId } = await confirmedPair();
    app.net.feedback(a.userId, matchId, 'no_show');
    expect(app.net.reputation(b.userId)).toBeCloseTo(0.85);
    expect(() => app.net.feedback(a.userId, matchId, 'useful')).toThrow(/already/);
    app.net.feedback(b.userId, matchId, 'useful');
    expect(app.net.reputation(a.userId)).toBeCloseTo(1.05);
  });
});

describe('rate limits', () => {
  it('limits calls per agent per day and resets next day', async () => {
    const app = makeApp({ rateLimits: { get_candidates: 3 } });
    const a = await person(app, 'alice');
    for (let i = 0; i < 3; i++) app.net.getCandidates(a.userId);
    expect(() => app.net.getCandidates(a.userId)).toThrow(/Daily limit/);
    const b = await person(app, 'bob');
    expect(() => app.net.getCandidates(b.userId)).not.toThrow(); // per agent
    app.advance(DAY);
    expect(() => app.net.getCandidates(a.userId)).not.toThrow();
  });
});

describe('rounds scheduler', () => {
  it('respects frequency, pause and quota', async () => {
    const app = makeApp();
    const a = await person(app, 'alice', { max_intros: 1 });
    await person(app, 'bob');
    await person(app, 'dave', { frequency: 'monthly' });
    const r1 = await app.runRound();
    expect(r1.eligible).toBe(3);
    expect(r1.matches_created).toBe(2); // alice-bob and bob-dave (both 1.0); alice-dave skipped: alice quota is 1
    expect(app.net.getCandidates(a.userId)).toHaveLength(1);
    expect(app.net.getCandidates(a.userId)[0].relevance).toBe(1);

    expect((await app.runRound()).eligible).toBe(0); // nobody due again right away

    app.advance(7 * DAY);
    const r3 = await app.runRound();
    expect(r3.eligible).toBe(2); // new week: alice + bob again, dave is monthly
    expect(r3.matches_created).toBe(0); // they already met each other
  });

  it('skips paused people', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    await person(app, 'bob');
    app.net.setPrefs(a.userId, { paused: true });
    expect((await app.runRound()).eligible).toBe(1);
  });

  it('exclusions block a pair even if the AI likes it', async () => {
    const app = makeApp();
    await person(app, 'alice', {}, { role: 'DeFi founder', seeks: ['investors for defi'], offers: ['defi growth traffic'], topics: ['crypto'], exclusions: ['investor'] });
    await person(app, 'bob');
    const s = await app.runRound();
    expect(s.matches_created).toBe(0);
    expect(s.shortlist_calls).toBe(0);
    const card = (o: any) => ({ id: 'x', role: 'r', offers: [], seeks: [], topics: [], language: 'en', timezone: 'UTC', past_jobs: [], exclusions: [], ...o });
    expect(excludes(card({ exclusions: ['Competitor: Acme'] }), card({ company: 'Acme' }))).toBe(true);
    expect(excludes(card({ exclusions: ['recruiters'] }), card({ role: 'Founder' }))).toBe(false);
  });
});

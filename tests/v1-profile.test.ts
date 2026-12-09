import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { migrate } from '../src/db.js';
import { HOUR } from '../src/util.js';
import { approvedProfile, login, makeApp, person, profileFor, type TestApp } from './helpers.js';
import { call, mcpLogin, serveMcp } from './mcp-helpers.js';

describe('migration 3 converts v2 data correctly', () => {
  it('0..1 scores and thresholds become 0-100, old profiles stay live as legacy-approved, old tokens get an expiry', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    expect(migrate(db, 2)).toBe(2);
    const t = Date.parse('2026-11-01T00:00:00Z');
    db.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)').run('u1', 'a@x.io', t);
    db.prepare(
      `INSERT INTO profiles (user_id, name, role, company, offers, seeks, topics, language, timezone, social_links, past_jobs, exclusions, updated_at)
       VALUES ('u1', 'Ann', 'Founder', 'Acme', '["a"]', '["b"]', '["t"]', 'en', 'UTC', '[]', '[]', '[]', ?)`,
    ).run(t);
    db.prepare('INSERT INTO meeting_prefs (user_id, min_relevance, updated_at) VALUES (?, ?, ?)').run('u1', 0.65, t);
    db.prepare(
      `INSERT INTO matches (id, round_id, user_a, user_b, ai_score, ai_summary, gets_a, gets_b, ai_provider, status, created_at, expires_at)
       VALUES ('m1', 'r', 'u1', 'u2', 0.62, 's', 'a', 'b', 'MOCK', 'proposed', ?, ?)`,
    ).run(t, t + 72 * HOUR);
    db.prepare('INSERT INTO api_tokens (token_hash, user_id, created_at) VALUES (?, ?, ?)').run('h', 'u1', t);

    expect(migrate(db)).toBe(3);
    expect(db.prepare('SELECT ai_score, score_a, score_b FROM matches').get()).toEqual({ ai_score: 62, score_a: 62, score_b: 62 });
    expect((db.prepare('SELECT min_relevance FROM meeting_prefs').get() as any).min_relevance).toBe(65);
    expect(db.prepare('SELECT approval_version, human_approved_at, approved_via FROM profiles').get()).toEqual({ approval_version: 1, human_approved_at: t, approved_via: 'legacy' });
    const snap = db.prepare('SELECT version, status, data FROM profile_snapshots').get() as any;
    expect(snap).toMatchObject({ version: 1, status: 'approved' });
    expect(JSON.parse(snap.data)).toMatchObject({ name: 'Ann', offers: ['a'], seeks: ['b'], company: 'Acme' });
    expect((db.prepare('SELECT expires_at FROM api_tokens').get() as any).expires_at).toBe(t + 90 * 86400000);
  });
});

describe('profile: the agent drafts, the human approves (TZ 5.2)', () => {
  it('a draft is not in matching; approval makes it live; a new draft keeps the old version live', async () => {
    const app = makeApp();
    const a = await login(app, 'alice@example.com');
    const b = await person(app, 'bob');
    app.net.setContacts(a.userId, { telegram: '@a' });

    const d1 = app.net.proposeProfile(a.userId, profileFor('alice'));
    expect(d1).toMatchObject({ version: 1, status: 'draft', in_matching: false, approval_channel: 'agent' });
    expect(d1.preview.seen_by_candidates_before_intro).not.toHaveProperty('name');
    expect(d1.preview.shown_only_after_both_confirm).toMatchObject({ name: 'Alice', social_links: [{ network: 'x', handle_or_url: '@alice' }] });
    expect(d1.confirm_url).toMatch(/^http:\/\/localhost:8787\/confirm\/[\w-]{20,}$/);
    expect(app.net.getProfile(a.userId)).toBeNull();
    expect(app.net.readiness(a.userId).missing).toEqual(['profile_approval']);
    expect((await app.runRound()).eligible).toBe(1); // only bob: alice's draft is not in the pool

    const ok = app.net.decideProfile(a.userId, 1, true, 'agent');
    expect(ok).toMatchObject({ version: 1, status: 'approved', approved_via: 'agent', in_matching: true, missing: [] });
    expect(app.net.profileStatus(a.userId).approval).toMatchObject({ version: 1, approved_via: 'agent' });

    // update later: new version 2 is a draft, version 1 stays live and in matching
    const d2 = app.net.proposeProfile(a.userId, { ...profileFor('alice'), role: 'DeFi founder, raising seed' });
    expect(d2).toMatchObject({ version: 2, in_matching: true, live_version: 1 });
    expect(app.net.getProfile(a.userId)!.role).toBe('DeFi founder');
    expect(() => app.net.decideProfile(a.userId, 1, true, 'agent')).toThrow(/not a draft/);
    // a newer draft supersedes an older one
    app.net.proposeProfile(a.userId, { ...profileFor('alice'), role: 'v3' });
    expect(() => app.net.decideProfile(a.userId, 2, true, 'agent')).toThrow(/superseded/);
    expect(app.net.decideProfile(a.userId, 3, false, 'agent')).toMatchObject({ status: 'rejected', in_matching: true });
    expect(app.net.getProfile(a.userId)!.role).toBe('DeFi founder');
    const d4 = app.net.proposeProfile(a.userId, { ...profileFor('alice'), role: 'v4' });
    app.net.decideProfile(a.userId, d4.version, true, 'agent');
    expect(app.net.profileStatus(a.userId)).toMatchObject({ profile: { role: 'v4' }, approval: { version: 4 }, draft: null });
    const statuses = app.db.prepare('SELECT version, status FROM profile_snapshots WHERE user_id = ? ORDER BY version').all(a.userId);
    expect(statuses).toEqual([
      { version: 1, status: 'replaced' },
      { version: 2, status: 'superseded' },
      { version: 3, status: 'rejected' },
      { version: 4, status: 'approved' },
    ]);
    expect(() => app.net.decideProfile(b.userId, 4, true, 'agent')).toThrow(/No profile draft/); // not someone else's
  });

  it('approve_profile can approve the pending agent note shown with the draft', async () => {
    const app = makeApp();
    const a = await login(app, 'a@example.com');
    const d = app.net.proposeProfile(a.userId, profileFor('alice'));
    app.net.proposeNote(a.userId, 'Alice climbs every weekend, bakes sourdough and runs a small reading club about the history of money and markets. She is curious, direct and kind, and loves long walks with her dog after work.');
    const r = app.net.decideProfile(a.userId, d.version, true, 'agent', { approvePendingNote: true });
    expect(r.agent_note).toMatchObject({ status: 'approved' });
    expect(app.net.card(a.userId)!.agent_note).toContain('sourdough');
  });

  it('nobody is matched without at least one contact to reveal', async () => {
    const app = makeApp();
    const a = await login(app, 'alice@example.com');
    approvedProfile(app, a.userId, profileFor('alice'));
    await person(app, 'bob');
    expect(app.net.readiness(a.userId).missing).toEqual(['contacts']);
    expect((await app.runRound()).eligible).toBe(1);
    app.net.setContacts(a.userId, { email: 'alice@example.com' });
    app.advance(8 * 24 * HOUR);
    const s = await app.runRound();
    expect(s.eligible).toBe(2);
    expect(s.matches_created).toBe(1);
  });

  it('hide_company / hide_past_jobs hide them on the card until both confirm; the AI still sees them', async () => {
    const app = makeApp();
    const a = await person(app, 'alice', {}, { role: 'DeFi founder', company: 'Stealth Labs', seeks: ['investors for defi'], offers: ['defi growth traffic'], topics: ['crypto', 'climbing'] });
    const v = app.net.proposeProfile(a.userId, { ...profileFor('alice'), company: 'Stealth Labs', past_jobs: ['Secret Corp'], hide_company: true, hide_past_jobs: true });
    expect(v.preview.seen_by_candidates_before_intro).not.toHaveProperty('company');
    expect(v.preview.shown_only_after_both_confirm).toMatchObject({ company: 'Stealth Labs', past_jobs: ['Secret Corp'] });
    app.net.decideProfile(a.userId, v.version, true, 'agent');
    const b = await person(app, 'bob', { auto_approve: true });
    app.net.setPrefs(a.userId, { auto_approve: true });
    expect(app.net.card(a.userId)!.company).toBe('Stealth Labs');
    await app.runRound();
    const [c] = app.net.getCandidates(b.userId);
    expect(c.candidate!.company).toBe('(hidden until you both confirm)');
    expect(c.candidate!.past_jobs).toEqual([]);
    app.net.evaluate(a.userId, c.match_id, 'yes', '', 'agent');
    app.net.evaluate(b.userId, c.match_id, 'yes', '', 'agent');
    expect(app.net.getIntros(b.userId)[0]).toMatchObject({ status: 'confirmed', candidate: { company: 'Stealth Labs', past_jobs: ['Secret Corp'] } });
  });
});

describe('one-time confirmation link (TZ 5.2 option 3)', () => {
  let srv: Awaited<ReturnType<typeof serveMcp>> | undefined;
  afterEach(async () => {
    await srv?.close();
    srv = undefined;
  });

  async function setup(config: Record<string, unknown> = {}) {
    const app: TestApp = makeApp(config as any);
    srv = await serveMcp(app);
    const pageUrl = (u: string) => u.replace('http://localhost:8787', srv!.base);
    return { app, pageUrl };
  }

  it('GET shows the public/private split and does not approve; POST approves once', async () => {
    const { app, pageUrl } = await setup();
    const a = await login(app, 'alice@example.com');
    const d = app.net.proposeProfile(a.userId, { ...profileFor('alice'), role: '<script>alert(1)</script> founder' });
    const url = pageUrl(d.confirm_url);
    const page = await fetch(url);
    expect(page.status).toBe(200);
    expect(page.headers.get('x-frame-options')).toBe('DENY');
    expect(page.headers.get('content-security-policy')).toContain("default-src 'none'");
    const html = await page.text();
    expect(html).toContain('Other people see this on the anonymous card');
    expect(html).toContain('Shown only after you both confirm');
    expect(html).not.toContain('<script>alert'); // escaped (tags are also stripped on save)
    expect(app.net.getProfile(a.userId)).toBeNull(); // GET did nothing

    const bad = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'action=hack' });
    expect(bad.status).toBe(400);
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'action=approve' });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('profile approved');
    expect(app.net.profileStatus(a.userId).approval).toMatchObject({ version: d.version, approved_via: 'link' });
    expect((await fetch(url)).status).toBe(410); // single use
  });

  it('expired links and links of a superseded draft do not work; reject works', async () => {
    const { app, pageUrl } = await setup();
    const a = await login(app, 'alice@example.com');
    const d1 = app.net.proposeProfile(a.userId, profileFor('alice'));
    const d2 = app.net.proposeProfile(a.userId, profileFor('alice'));
    expect((await fetch(pageUrl(d1.confirm_url))).status).toBe(410);
    app.advance(73 * HOUR);
    expect((await fetch(pageUrl(d2.confirm_url))).status).toBe(410);
    const fresh = app.net.requestApprovalLink(a.userId);
    expect(fresh.version).toBe(d2.version);
    const res = await fetch(pageUrl(fresh.confirm_url), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'action=reject' });
    expect(await res.text()).toContain('rejected');
    expect(app.net.getProfile(a.userId)).toBeNull();
  });

  it('PROFILE_APPROVAL=link: the agent cannot approve, the human gets the link by email', async () => {
    const { app, pageUrl } = await setup({ profileApproval: 'link' });
    const { c, userId } = await mcpLogin(app, srv!.connect, 'alice@example.com');
    const d = await call(c, 'propose_profile', profileFor('alice'));
    expect(d.approval_channel).toBe('link');
    await expect(call(c, 'approve_profile', { version: d.version, approve: true })).rejects.toMatchObject({ code: 'human_link_required' });
    const mail = app.mail.sent.at(-1)!;
    expect(mail).toMatchObject({ to: 'alice@example.com', subject: '0xLarp: approve your profile' });
    const link = mail.text.match(/http\S+\/confirm\/\S+/)![0];
    await fetch(pageUrl(link), { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'action=approve' });
    expect((await call(c, 'get_profile')).approval).toMatchObject({ approved_via: 'link' });
    expect(app.net.getProfile(userId)!.name).toBe('Alice');
  });
});

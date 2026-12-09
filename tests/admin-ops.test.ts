import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { csvCell, toCsv } from '../src/admin/csv.js';
import { parseDate } from '../src/admin/ops.js';
import { createHttpApp } from '../src/http.js';
import { DAY } from '../src/util.js';
import { checkToken } from '../src/auth/tokens.js';
import { T0, login, makeApp, person, profileFor, type TestApp } from './helpers.js';

const TOKEN = 'ops-test-admin-token-123';
const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
});

async function serve(app: TestApp): Promise<string> {
  const { http } = createHttpApp(app);
  const server = await new Promise<Server>((resolve) => {
    const s = http.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push(server);
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

const H = { Authorization: `Bearer ${TOKEN}` };
const adminApp = () => makeApp({ admin: { token: TOKEN } });

/** alice+bob confirm and open contacts WITHOUT leaving feedback; dave's pair gets a report. */
async function world(app: TestApp) {
  const a = await person(app, 'alice', { auto_approve: true });
  const b = await person(app, 'bob');
  const d = await person(app, 'dave');
  await app.runRound();
  const ms = app.db.prepare('SELECT * FROM matches ORDER BY ai_score DESC').all() as any[];
  const ab = ms.find((m) => [m.user_a, m.user_b].includes(a.userId) && [m.user_a, m.user_b].includes(b.userId));
  app.net.evaluate(a.userId, ab.id, 'yes', 'private reason SECRET-REASON', 'agent');
  app.net.evaluate(b.userId, ab.id, 'yes', 'human said yes', 'human');
  app.net.confirmIntro(b.userId, ab.id, 'yes', 'human');
  app.net.getContacts(a.userId, ab.id);
  const bd = ms.find((m) => m.id !== ab.id && [m.user_a, m.user_b].includes(d.userId));
  app.net.report(d.userId, bd.id, '=HYPERLINK("http://evil","click")');
  return { a, b, d, ab, bd };
}

async function get(base: string, p: string, raw = false): Promise<any> {
  const r = await fetch(`${base}/admin/api${p}`, { headers: H });
  expect(r.status, p).toBe(200);
  return raw ? r.text() : r.json();
}
const post = (base: string, p: string, body: unknown) =>
  fetch(`${base}/admin/api${p}`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

describe('funnel and KPIs', () => {
  it('counts a meeting by opened contacts, not by feedback', async () => {
    const app = adminApp();
    const base = await serve(app);
    await world(app);
    const o = await get(base, '/overview');
    expect(o.feedback).toEqual({ useful: 0, not_useful: 0, no_show: 0 });
    const byKey = Object.fromEntries(o.funnel.map((s: any) => [s.key, s]));
    expect(byKey.agents_yes.count).toBe(1);
    expect(byKey.humans_confirmed.count).toBe(1);
    expect(byKey.met.count).toBe(1); // contacts opened, no feedback
    expect(byKey.useful.count).toBe(0);
    expect(byKey.useful.optional).toBe(true);
    expect(byKey.met.of_previous).toBe(1);
    expect(byKey.proposed.of_previous).toBeNull();
  });

  it('computes the section 9.3 ratios from real rows and null when there is no data', async () => {
    const empty = adminApp();
    const baseEmpty = await serve(empty);
    const k0 = await get(baseEmpty, '/kpis');
    expect(k0.confirmed_of_proposed).toBeNull();
    expect(k0.useful_of_feedback).toBeNull();
    expect(k0.returned_after_7d).toBeNull();

    const app = adminApp();
    const base = await serve(app);
    const { a, ab } = await world(app);
    app.net.feedback(a.userId, ab.id, 'useful');
    const k = await get(base, '/kpis');
    const total = (app.db.prepare('SELECT COUNT(*) AS c FROM matches').get() as any).c;
    expect(k.confirmed_of_proposed).toBeCloseTo(1 / total, 2);
    expect(k.contacts_opened_of_confirmed).toBe(1);
    expect(k.feedback_of_confirmed).toBe(1);
    expect(k.useful_of_feedback).toBe(1);
    // alice (auto_approve) decided as agent in her one decision
    expect(k.agent_decisions_of_auto_approve).toBe(1);
    expect(k.counts.feedback.useful).toBe(1);
  });

  it('measures return after 7 days from token use', async () => {
    const app = adminApp();
    const base = await serve(app);
    const a = await person(app, 'alice');
    const b = await person(app, 'bob');
    app.advance(8 * DAY);
    app.db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE user_id = ?').run(app.clock(), a.userId);
    const k = await get(base, '/kpis');
    expect(k.returned_after_7d_base).toBe(2);
    expect(k.returned_after_7d).toBe(0.5);
    void b;
  });

  it('histogram is a fixed 0..100 scale in ten buckets of 10 points', async () => {
    const app = adminApp();
    const base = await serve(app);
    await world(app);
    const o = await get(base, '/overview');
    expect(o.score_scale).toBe(100);
    expect(o.score_histogram).toHaveLength(10);
    expect(o.score_histogram[0]).toMatchObject({ from: 0, to: 10 });
    expect(o.score_histogram[9].to).toBe(100);
    expect(o.score_histogram.reduce((s: number, h: any) => s + h.count, 0)).toBe(o.matches.candidates);
    // a low score and a perfect 100 land in the first and the last bucket (a legacy-looking value of 1 is 1 point, not 100%)
    app.db.prepare('UPDATE matches SET ai_score = 1').run();
    const low = await get(base, '/overview');
    expect(low.score_scale).toBe(100);
    expect(low.score_histogram[0].count).toBe(low.matches.candidates);
    app.db.prepare('UPDATE matches SET ai_score = 100').run();
    expect((await get(base, '/overview')).score_histogram[9].count).toBe(low.matches.candidates);
  });

  it('counts a meeting by an opened contact OR a call summary (decision 12.1 item 10)', async () => {
    const app = adminApp();
    const base = await serve(app);
    const a = await person(app, 'alice', { auto_approve: true });
    const b = await person(app, 'bob', { auto_approve: true });
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.net.evaluate(a.userId, m.match_id, 'yes', '', 'agent');
    app.net.evaluate(b.userId, m.match_id, 'yes', '', 'agent'); // auto_approve: confirmed for both, nobody opened contacts
    let f = Object.fromEntries((await get(base, '/overview')).funnel.map((s: any) => [s.key, s.count]));
    expect(f.humans_confirmed).toBe(1);
    expect(f.met).toBe(0);
    app.calls.consent(a.userId, m.match_id, 'yes');
    app.calls.consent(b.userId, m.match_id, 'yes');
    await app.calls.submit(a.userId, m.match_id, 'Alice: hello there, we agree to talk again.\nBob: yes, next step is a follow up call.');
    f = Object.fromEntries((await get(base, '/overview')).funnel.map((s: any) => [s.key, s.count]));
    expect(f.met).toBe(1);
  });
});

describe('v1 adapters: profile approval, flags, call summaries, tokens', () => {
  it('shows approval version, human_approved_at, approved_via and a waiting draft per user', async () => {
    const app = adminApp();
    const base = await serve(app);
    const a = await person(app, 'alice');
    const b = await login(app, 'bob@example.com');
    app.net.proposeProfile(b.userId, profileFor('bob')); // draft only: not approved
    app.net.proposeProfile(a.userId, { ...profileFor('alice'), role: 'Founder v2' }); // new draft next to the live v1

    const list = await get(base, '/users');
    const ua = list.users.find((u: any) => u.id === a.userId);
    const ub = list.users.find((u: any) => u.id === b.userId);
    expect(ua.approval).toMatchObject({ version: 1, approved_via: 'agent', draft_waiting: true, flagged: false });
    expect(ua.approval.human_approved_at).toBe(new Date(T0).toISOString());
    expect(ub.approval).toMatchObject({ human_approved_at: null, draft_waiting: true });
    expect((await get(base, '/users?status=draft_waiting')).total).toBe(2);
    expect((await get(base, '/users?status=not_approved')).users.map((u: any) => u.id)).toEqual([b.userId]);

    const card = await get(base, `/users/${a.userId}`);
    expect(card.approval.live).toMatchObject({ version: 1, approved_via: 'agent' });
    expect(card.approval.snapshots.map((x: any) => [x.version, x.status])).toEqual([[2, 'draft'], [1, 'approved']]);
    const ov = await get(base, '/overview');
    expect(ov.profiles).toMatchObject({ approved: 1, drafts_waiting: 2 });
  });

  it('lists soft flags for review (view only) without profile text or contacts', async () => {
    const app = adminApp();
    const base = await serve(app);
    const a = await login(app, 'alice@example.com');
    app.net.setContacts(a.userId, { telegram: '@alice_secret_contact' });
    app.net.proposeProfile(a.userId, { ...profileFor('alice'), offers: ['dev work, see https://example.org/portfolio'] });
    const fl = await get(base, '/flags');
    expect(fl.flagged).toHaveLength(1);
    expect(fl.flagged[0]).toMatchObject({ user_id: a.userId, version: 1, status: 'draft' });
    expect(JSON.stringify(fl.flagged[0].flags)).toMatch(/link_in_text/);
    const text = JSON.stringify(fl);
    expect(text).not.toContain('portfolio');
    expect(text).not.toContain('alice_secret_contact');
    expect((await get(base, '/users?status=flagged')).total).toBe(1);
    expect((await get(base, '/overview')).profiles.flagged).toBe(1);
    expect((await fetch(`${base}/admin/api/flags`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(404);
  });

  it('call summaries appear only as counters: no summary text, transcript or key points anywhere in the panel', async () => {
    const app = adminApp();
    const base = await serve(app);
    const a = await person(app, 'alice', { auto_approve: true });
    const b = await person(app, 'bob', { auto_approve: true });
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.net.evaluate(a.userId, m.match_id, 'yes', '', 'agent');
    app.net.evaluate(b.userId, m.match_id, 'yes', '', 'agent');
    app.calls.consent(a.userId, m.match_id, 'yes');
    app.calls.consent(b.userId, m.match_id, 'yes');
    const sum: any = await app.calls.submit(a.userId, m.match_id, 'Alice: PRIVATE-TRANSCRIPT-MARKER we agree to share the deck.\nBob: yes, next step is Friday.');
    const dump = [
      JSON.stringify(await get(base, '/overview')),
      JSON.stringify(await get(base, '/kpis')),
      JSON.stringify(await get(base, `/users/${a.userId}`)),
      JSON.stringify(await get(base, '/matches')),
      await get(base, '/metrics', true),
      await get(base, '/export/users', true),
      await get(base, '/export/matches', true),
      await get(base, '/export/funnel', true),
    ].join('\n');
    expect(dump).not.toContain('PRIVATE-TRANSCRIPT-MARKER');
    expect(dump).not.toContain(sum.summary);
    for (const kp of sum.key_points as string[]) expect(dump).not.toContain(kp);
    const k = await get(base, '/kpis');
    expect(k.call_summaries).toBe(1);
    expect(k.calls).toMatchObject({ summaries: 1, transcripts_stored: 1, jobs_by_status: { done: 1 } });
    expect((await get(base, `/users/${a.userId}`)).call_summaries.jobs_by_status).toEqual({ done: 1 });
  });
});

describe('status, health and alerts', () => {
  it('serves a status page without secrets and a public /health that checks the database', async () => {
    const app = makeApp({ admin: { token: TOKEN, password: 'a-very-long-password-1' }, llm: { provider: 'mock', baseUrl: 'x', model: 'm', apiKey: 'sk-SHOULD-NOT-LEAK' } });
    const base = await serve(app);
    const s = await get(base, '/status');
    expect(s).toMatchObject({ ok: true, llm: { is_mock: true }, mailer: 'console', admin: { password_set: true, token_set: true } });
    expect(s.db).toMatchObject({ quick_check: 'ok', path: ':memory:' });
    expect(s.db.schema_version).toBeGreaterThanOrEqual(2);
    expect(s.warnings.join(' ')).toMatch(/MOCK/);
    const text = JSON.stringify(s);
    for (const secret of [TOKEN, 'a-very-long-password-1', 'sk-SHOULD-NOT-LEAK']) expect(text).not.toContain(secret);

    const h = await (await fetch(`${base}/health`)).json();
    expect(h).toMatchObject({ ok: true, db: true, mock_llm: true });
    expect(h.version).toBeTruthy();
    expect(JSON.stringify(h)).not.toMatch(/users|count/);

    app.db.close();
    const broken = await fetch(`${base}/health`);
    expect(broken.status).toBe(503);
    expect((await broken.json()).db).toBe(false);
  });

  it('raises alerts for open reports, AI errors and a stalled round', async () => {
    const app = makeApp({ admin: { token: TOKEN }, roundIntervalMinutes: 10 });
    const base = await serve(app);
    await world(app);
    app.db.prepare(`INSERT INTO llm_calls (created_at, kind, provider, model, status, latency_ms, error) VALUES (?, 'score', 'x', 'm', 'error', 5, 'boom')`).run(app.clock());
    const codes = (await get(base, '/alerts')).alerts.map((a: any) => a.code);
    expect(codes).toContain('reports_open');
    expect(codes).toContain('reports_new_24h');
    expect(codes).toContain('llm_errors_24h');
    expect(codes).not.toContain('rounds_stalled');
    app.advance(DAY);
    expect((await get(base, '/alerts')).alerts.map((a: any) => a.code)).toContain('rounds_stalled');
  });
});

describe('tokens and sessions never expose secrets', () => {
  it('lists tokens by fingerprint, supports filters and revocation with audit', async () => {
    const app = adminApp();
    const base = await serve(app);
    const { a, b } = await world(app);
    const rawHash = (app.db.prepare('SELECT token_hash FROM api_tokens WHERE user_id = ?').get(a.userId) as any).token_hash as string;

    const list = await get(base, '/tokens');
    expect(list.totals.active).toBe(3);
    const text = JSON.stringify(list);
    expect(text).not.toContain(a.token);
    expect(text).not.toContain(rawHash);
    expect(list.tokens.find((t: any) => t.user_id === a.userId).fingerprint).toBe(rawHash.slice(0, 8));

    expect((await get(base, `/tokens?user=${b.userId}`)).tokens).toHaveLength(1);
    const ud = await get(base, `/users/${a.userId}`);
    expect(JSON.stringify(ud)).not.toContain(rawHash);
    expect(ud.tokens).toHaveLength(1);

    // revoke one token by fingerprint: the agent loses access
    expect((await post(base, `/tokens/${rawHash.slice(0, 8)}/revoke`, {})).status).toBe(400); // reason required
    const r = await post(base, `/tokens/${rawHash.slice(0, 8)}/revoke`, { reason: 'lost laptop' });
    expect(r.status).toBe(200);
    expect((await get(base, '/tokens?state=revoked')).tokens.map((t: any) => t.user_id)).toEqual([a.userId]);
    const mcp = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: `Bearer ${a.token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(mcp.status).toBe(401);

    // revoke all tokens of a user
    expect((await post(base, '/users/nope/revoke-tokens', { reason: 'x' })).status).toBe(404);
    const all = await (await post(base, `/users/${b.userId}/revoke-tokens`, { reason: 'abuse' })).json();
    expect(all).toMatchObject({ id: b.userId, revoked: 1 });
    expect((await get(base, '/tokens')).totals).toMatchObject({ active: 1, revoked: 2 });

    const audit = (await get(base, '/audit')).entries.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['revoke_token', 'revoke_tokens']));
    expect((await get(base, '/audit?action=revoke_tokens')).entries).toHaveLength(1);
  });

  it('shows admin sessions and login activity counts without values', async () => {
    const app = makeApp({ admin: { password: 'pw-for-sessions-test' } });
    const base = await serve(app);
    const login = await fetch(`${base}/admin/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: 'pw-for-sessions-test' }) });
    const cookie = login.headers.get('set-cookie')!.split(';')[0];
    const r = await fetch(`${base}/admin/api/sessions`, { headers: { Cookie: cookie } });
    const s = await r.json();
    expect(s.admin_sessions).toHaveLength(1);
    expect(s.admin_sessions[0].fingerprint).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(s)).not.toContain(cookie.split('=')[1]);
    expect(s).toMatchObject({ mcp_live_sessions: 0, email_codes_24h: { sent: 0 } });
  });

  it('shows expires_at, expired and revoked states of the v1 tokens; a revoked token stops working in MCP', async () => {
    const app = adminApp();
    const base = await serve(app);
    const a = await person(app, 'alice');
    let t = await get(base, '/tokens');
    expect(t.has_expiry_column).toBe(true);
    expect(t.tokens[0].state).toBe('active');
    expect(t.tokens[0].expires_at).toBe(new Date(T0 + 90 * DAY).toISOString());
    app.advance(91 * DAY);
    t = await get(base, '/tokens');
    expect(t.tokens[0].state).toBe('expired');
    expect(t.totals.expired).toBe(1);
    expect(checkToken(app.db, a.token, () => app.clock())).toMatchObject({ ok: false, reason: 'expired' });
    app.setNow(T0 + DAY);
    const fp = (await get(base, '/tokens')).tokens[0].fingerprint;
    expect((await post(base, `/tokens/${fp}/revoke`, { reason: 'leaked' })).status).toBe(200);
    t = await get(base, '/tokens');
    expect(t.tokens[0].state).toBe('revoked');
    expect(checkToken(app.db, a.token, () => app.clock())).toMatchObject({ ok: false, reason: 'revoked' });
    const csv = await get(base, '/export/tokens', true);
    expect(csv).not.toContain(a.token);
  });
});

describe('filters', () => {
  it('filters users, matches, llm calls and audit by date, round, status, provider and reputation', async () => {
    const app = adminApp();
    const base = await serve(app);
    const { a, b } = await world(app);
    app.db.prepare('UPDATE users SET reputation = 0.5 WHERE id = ?').run(b.userId);

    expect((await get(base, '/users?min_rep=0.9')).total).toBe(2);
    expect((await get(base, '/users?max_rep=0.9')).users.map((u: any) => u.id)).toEqual([b.userId]);
    expect((await get(base, '/users?provider=email')).total).toBe(3);
    expect((await get(base, '/users?provider=github')).total).toBe(0);
    expect((await get(base, '/users?from=2026-11-19&to=2026-11-19')).total).toBe(3);
    expect((await get(base, '/users?from=2026-11-20')).total).toBe(0);

    const round = (app.db.prepare('SELECT id FROM rounds').get() as any).id;
    const total = (await get(base, '/matches')).matches.length;
    expect((await get(base, `/matches?round=${round}`)).matches).toHaveLength(total);
    expect((await get(base, '/matches?round=other')).matches).toHaveLength(0);
    expect((await get(base, '/matches?from=2026-11-19&to=2026-11-19')).matches).toHaveLength(total);
    expect((await get(base, '/matches?to=2026-11-18')).matches).toHaveLength(0);
    expect((await get(base, `/matches?user=${a.userId}&status=confirmed`)).matches).toHaveLength(1);

    const calls = (await get(base, '/llm')).calls.length;
    expect(calls).toBeGreaterThan(0);
    expect((await get(base, '/llm?status=error')).calls).toHaveLength(0);
    expect((await get(base, '/llm?status=ok')).calls).toHaveLength(calls);
    expect((await get(base, '/llm?kind=nope')).calls).toHaveLength(0);
    expect((await get(base, '/rounds?errors_only=1')).rounds).toHaveLength(0);

    const bad = await fetch(`${base}/admin/api/matches?from=not-a-date`, { headers: H });
    expect(bad.status).toBe(400);
  });

  it('parses dates with inclusive end of day', () => {
    expect(parseDate('2026-11-19')).toBe(Date.parse('2026-11-19T00:00:00Z'));
    expect(parseDate('2026-11-19', true)).toBe(Date.parse('2026-11-20T00:00:00Z') - 1);
    expect(parseDate(undefined)).toBeUndefined();
    expect(() => parseDate('zzz')).toThrow();
  });
});

describe('CSV export', () => {
  it('escapes cells and neutralizes spreadsheet formulas', () => {
    expect(csvCell('=SUM(A1)')).toBe("'=SUM(A1)");
    expect(csvCell('+1')).toBe("'+1");
    expect(csvCell('-1')).toBe("'-1");
    expect(csvCell('@x')).toBe("'@x");
    expect(csvCell(-1)).toBe('-1'); // a negative number is a number, not a formula
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"\nnow')).toBe('"say ""hi""\nnow"');
    expect(csvCell(null)).toBe('');
    expect(csvCell({ a: 1 })).toBe('"{""a"":1}"');
    expect(toCsv(['x', 'y'], [{ x: 1, y: 'a' }])).toBe('x,y\n1,a\n');
  });

  it('exports every dataset with filters, hides private data and writes an audit entry', async () => {
    const app = adminApp();
    const base = await serve(app);
    const { a } = await world(app);
    const exp = async (name: string, qs = '') => {
      const r = await fetch(`${base}/admin/api/export/${name}${qs}`, { headers: H });
      expect(r.status, name).toBe(200);
      expect(r.headers.get('content-type')).toContain('text/csv');
      expect(r.headers.get('content-disposition')).toContain(`0xlarp-${name.replace(/\.csv$/, "")}-`);
      return r.text();
    };

    const users = await exp('users.csv');
    expect(users.split('\n')[0]).toContain('id,email,name');
    expect(users.trim().split('\n')).toHaveLength(4);
    expect(users).toContain('alice@example.com');
    expect(users).not.toMatch(/_tg/); // contact values

    const matches = await exp('matches', `?user=${a.userId}`);
    expect(matches).not.toContain('SECRET-REASON');
    expect(matches).not.toMatch(/_tg/);
    expect(matches.split('\n')[0]).toContain('ai_score');

    const reports = await exp('reports');
    expect(reports).toContain(`'=HYPERLINK`); // neutralized
    expect(reports).not.toMatch(/^=HYPERLINK/m);

    expect((await exp('llm')).split('\n')[0]).toContain('latency_ms');
    expect((await exp('tokens')).trim().split('\n')).toHaveLength(4);
    expect(await exp('tokens')).not.toContain(a.token);
    expect(await exp('funnel')).toContain('humans_confirmed');
    await exp('audit');

    const none = await exp('users', '?status=suspended');
    expect(none.trim().split('\n')).toHaveLength(1); // header only

    expect((await fetch(`${base}/admin/api/export/nope`, { headers: H })).status).toBe(404);
    expect((await fetch(`${base}/admin/api/export/users`)).status).toBe(401);

    const entries = (await get(base, '/audit?action=export')).entries;
    expect(entries.length).toBeGreaterThanOrEqual(7);
    expect(entries[0]).toMatchObject({ target_type: 'dataset' });
  });
});

describe('metrics text and static pages', () => {
  it('serves Prometheus text behind admin auth', async () => {
    const app = adminApp();
    const base = await serve(app);
    await world(app);
    const text = await get(base, '/metrics', true);
    expect(text).toContain('# TYPE larp_users_total gauge');
    expect(text).toMatch(/^larp_users_total 3$/m);
    expect(text).toMatch(/^larp_matches_confirmed 1$/m);
    expect(text).toMatch(/^larp_reports_open 1$/m);
    expect(text).not.toContain('larp_db_size_bytes'); // in-memory database has no file
    expect((await fetch(`${base}/admin/api/metrics`)).status).toBe(401);
  });

  it('requires JSON for state-changing calls and serves the new operations pages behind login', async () => {
    const app = adminApp();
    const base = await serve(app);
    const a = await person(app, 'alice');
    const form = await fetch(`${base}/admin/api/users/${a.userId}/revoke-tokens`, { method: 'POST', headers: { ...H, 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'reason=x' });
    expect(form.status).toBe(415);
    expect((await fetch(`${base}/admin/assets/ops.js`, { redirect: 'manual' })).status).toBe(302);
    const js = await fetch(`${base}/admin/assets/ops.js`, { headers: H });
    expect(js.status).toBe(200);
    expect(await js.text()).toContain('AdminOps');
    const html = await (await fetch(`${base}/admin/`, { headers: H })).text();
    for (const route of ['#/status', '#/metrics', '#/tokens', '#/exports']) expect(html).toContain(route);
  });
});

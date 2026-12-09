import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { createHttpApp } from '../src/http.js';
import { OpenAICompatibleProvider } from '../src/llm/openai.js';
import { makeApp, person, type TestApp } from './helpers.js';

const PW = 'test-admin-password-123';
const TOKEN = 'test-admin-token-xyz';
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

async function loginCookie(base: string, password = PW): Promise<string> {
  const res = await fetch(`${base}/admin/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password }),
  });
  expect(res.status).toBe(303);
  return res.headers.get('set-cookie')!.split(';')[0];
}

const adminApp = () => makeApp({ admin: { password: PW, token: TOKEN } });

/** Builds a small world: 3 people, a round, a confirmed intro with contacts + feedback, a report, a block. */
async function world(app: TestApp) {
  const a = await person(app, 'alice', { auto_approve: true });
  const b = await person(app, 'bob');
  const d = await person(app, 'dave');
  await app.runRound();
  const ms = app.db.prepare('SELECT * FROM matches ORDER BY ai_score DESC').all() as any[];
  const ab = ms.find((m) => [m.user_a, m.user_b].includes(a.userId) && [m.user_a, m.user_b].includes(b.userId));
  app.net.evaluate(a.userId, ab.id, 'yes', 'agent likes it', 'agent');
  app.net.evaluate(b.userId, ab.id, 'yes', 'human said yes', 'human');
  app.net.confirmIntro(b.userId, ab.id, 'yes', 'human');
  app.net.getContacts(a.userId, ab.id);
  app.net.feedback(a.userId, ab.id, 'useful');
  const bd = ms.find((m) => m.id !== ab.id && [m.user_a, m.user_b].includes(d.userId));
  app.net.report(d.userId, bd.id, 'spammy pitch');
  return { a, b, d, ab, bd };
}

describe('admin auth', () => {
  it('is disabled with a clear message when ADMIN_PASSWORD/ADMIN_TOKEN are not set', async () => {
    const base = await serve(makeApp());
    const page = await fetch(`${base}/admin/login`);
    expect(page.status).toBe(503);
    expect(await page.text()).toContain('ADMIN_PASSWORD');
    expect((await fetch(`${base}/admin/api/overview`)).status).toBe(503);
    expect((await fetch(`${base}/admin/`, { redirect: 'manual' })).status).toBe(302);
  });

  it('no session -> 401 for API, redirect for pages; MCP tokens are not admin', async () => {
    const app = adminApp();
    const base = await serve(app);
    expect((await fetch(`${base}/admin/api/overview`)).status).toBe(401);
    const page = await fetch(`${base}/admin/`, { redirect: 'manual' });
    expect(page.status).toBe(302);
    expect(page.headers.get('location')).toBe('/admin/login');
    expect((await fetch(`${base}/admin/assets/app.js`, { redirect: 'manual' })).status).toBe(302);
    const u = await person(app, 'alice');
    expect((await fetch(`${base}/admin/api/overview`, { headers: { Authorization: `Bearer ${u.token}` } })).status).toBe(401);
  });

  it('wrong password -> 401; right password -> httpOnly cookie session; logout ends it', async () => {
    const base = await serve(adminApp());
    const bad = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=nope' });
    expect(bad.status).toBe(401);
    expect(await bad.text()).toContain('Wrong password');
    const badJson = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'nope' }) });
    expect(badJson.status).toBe(401);

    const res = await fetch(`${base}/admin/login`, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: PW }) });
    expect(res.status).toBe(303);
    const sc = res.headers.get('set-cookie')!;
    expect(sc).toMatch(/an_admin=.+; HttpOnly; SameSite=Strict; Path=\/admin/);
    const cookie = sc.split(';')[0];
    const page = await fetch(`${base}/admin/`, { headers: { cookie } });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Agent Net admin');
    expect((await fetch(`${base}/admin/assets/app.js`, { headers: { cookie } })).status).toBe(200);
    expect((await fetch(`${base}/admin/api/overview`, { headers: { cookie } })).status).toBe(200);

    await fetch(`${base}/admin/logout`, { method: 'POST', headers: { cookie }, redirect: 'manual' });
    expect((await fetch(`${base}/admin/api/overview`, { headers: { cookie } })).status).toBe(401);
  });

  it('ADMIN_TOKEN works as bearer and as login secret; brute force is rate limited', async () => {
    const base = await serve(adminApp());
    expect((await fetch(`${base}/admin/api/overview`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status).toBe(200);
    expect((await fetch(`${base}/admin/api/overview`, { headers: { Authorization: `Bearer ${PW}x` } })).status).toBe(401);
    await loginCookie(base, TOKEN);
    for (let i = 0; i < 10; i++) {
      await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'password=wrong' });
    }
    const blocked = await fetch(`${base}/admin/login`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ password: PW }) });
    expect(blocked.status).toBe(429);
  });
});

describe('admin API', () => {
  it('serves every read endpoint from real data', async () => {
    const app = adminApp();
    const base = await serve(app);
    const { a, b, d, ab } = await world(app);
    const H = { headers: { Authorization: `Bearer ${TOKEN}` } };
    const get = async (p: string) => {
      const r = await fetch(`${base}/admin/api${p}`, H);
      expect(r.status, p).toBe(200);
      return r.json() as Promise<any>;
    };

    const o = await get('/overview');
    expect(o.users).toMatchObject({ total: 3, with_profile: 3, active: 3, auto_approve: 1 });
    expect(o.rounds.total).toBe(1);
    expect(o.matches.candidates).toBeGreaterThanOrEqual(2);
    expect(o.matches.both_agents_yes).toBe(1);
    expect(o.matches.confirmed).toBe(1);
    expect(o.matches.contacts_opened).toBe(1);
    expect(o.matches.decisions).toEqual({ by_human: 1, by_agent: 1 });
    expect(o.feedback).toEqual({ useful: 1, not_useful: 0, no_show: 0 });
    expect(o.funnel.map((f: any) => f.count).slice(1)).toEqual([1, 1, 1, 1]);
    expect(o.moderation).toMatchObject({ reports_open: 1, reports_total: 1, blocks: 1 });
    expect(o.score_histogram.reduce((s: number, h: any) => s + h.count, 0)).toBe(o.matches.candidates);
    expect(o.llm).toMatchObject({ is_mock: true, cost_usd: null });
    expect(o.llm.calls).toBeGreaterThan(0);

    const ts = await get('/timeseries?days=7');
    expect(ts.labels).toHaveLength(7);
    expect(ts.users.reduce((x: number, y: number) => x + y, 0)).toBe(3);
    expect(ts.confirmed.at(-1)).toBe(1);

    expect((await get('/users')).total).toBe(3);
    expect((await get('/users?q=angel')).users.map((u: any) => u.name)).toEqual(['Bob']);
    expect((await get('/users?status=auto_approve')).users.map((u: any) => u.id)).toEqual([a.userId]);

    const ud = await get(`/users/${b.userId}`);
    expect(ud.profile).toMatchObject({ name: 'Bob', offers: ['investors for defi'] });
    expect(ud.prefs).toMatchObject({ frequency: 'weekly', auto_approve: false });
    expect(ud.identities[0].provider).toBe('email');
    expect(ud.contacts_shared).toEqual(['telegram']);
    expect(JSON.stringify(ud)).not.toContain('@bob_tg'); // contact values are not exposed
    expect(ud.matches.length).toBeGreaterThan(0);
    expect((await fetch(`${base}/admin/api/users/nope`, H)).status).toBe(404);

    const confirmed = (await get('/matches?status=confirmed')).matches;
    expect(confirmed).toHaveLength(1);
    const m = confirmed[0];
    expect(m.id).toBe(ab.id);
    const sides = [m.a, m.b];
    expect(sides.map((s: any) => s.agent_by).sort()).toEqual(['agent', 'human']);
    expect(sides.map((s: any) => s.human_by).sort()).toEqual(['auto', 'human']);
    expect((await get('/matches?min_score=101')).matches).toHaveLength(0); // 0-100 scale

    const rounds = (await get('/rounds')).rounds;
    expect(rounds[0]).toMatchObject({ provider: 'MOCK', eligible: 3 });
    expect(rounds[0].duration_ms).toBeGreaterThanOrEqual(0);

    const rep = await get('/reports');
    expect(rep.reports).toHaveLength(1);
    expect(rep.reports[0]).toMatchObject({ reason: 'spammy pitch', reporter_id: d.userId, status: 'open' });
    expect(rep.blocks).toHaveLength(1);

    const llm = (await get('/llm')).calls;
    expect(llm[0]).toMatchObject({ provider: 'MOCK', status: 'ok', cost_usd: null });
    expect((await get('/audit')).entries).toEqual([]);
  });

  it('admin actions change state and are audit-logged', async () => {
    const app = adminApp();
    const base = await serve(app);
    const { b, d } = await world(app);
    let cookie = await loginCookie(base);
    const post = (p: string, body: unknown, json = true) =>
      fetch(`${base}/admin/api${p}`, { method: 'POST', headers: { cookie, ...(json ? { 'Content-Type': 'application/json' } : {}) }, body: json ? JSON.stringify(body) : String(body) });

    expect((await fetch(`${base}/admin/api/users/${b.userId}/suspend`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status).toBe(401);
    expect((await post(`/users/${b.userId}/suspend`, 'reason=x', false)).status).toBe(415); // CSRF guard
    expect((await post(`/users/${b.userId}/suspend`, {})).status).toBe(400); // reason required

    expect((await post(`/users/${b.userId}/suspend`, { reason: 'spam' })).status).toBe(200);
    expect(() => app.net.assertActive(b.userId)).toThrow(/suspended/);
    app.advance(8 * 24 * 3600_000);
    expect((await app.runRound()).eligible).toBe(2); // suspended user is out of rounds
    expect((await post(`/users/${b.userId}/unsuspend`, { reason: 'x' })).status).toBe(401); // 12h session expired
    cookie = await loginCookie(base);
    expect((await post(`/users/${b.userId}/unsuspend`, { reason: 'appeal ok' })).status).toBe(200);
    expect(() => app.net.assertActive(b.userId)).not.toThrow();

    expect((await post(`/users/${d.userId}/reputation`, { value: 3, reason: 'x' })).status).toBe(400);
    expect((await post(`/users/${d.userId}/reputation`, { value: 0.7, reason: 'manual review' })).status).toBe(200);
    expect(app.net.reputation(d.userId)).toBe(0.7);

    const reportId = (app.db.prepare('SELECT id FROM reports').get() as any).id;
    expect((await post(`/reports/${reportId}/dismiss`, { note: 'not abuse' })).status).toBe(200);
    expect((await post(`/reports/${reportId}/dismiss`, { note: 'again' })).status).toBe(400);
    expect((app.db.prepare('SELECT status FROM reports').get() as any).status).toBe('dismissed');

    const audit = (await (await fetch(`${base}/admin/api/audit`, { headers: { cookie } })).json()) as any;
    expect(audit.entries.map((e: any) => e.action)).toEqual(['dismiss_report', 'set_reputation', 'unsuspend_user', 'suspend_user']);
    expect(audit.entries[1].details).toMatchObject({ to: 0.7, reason: 'manual review' });
    expect(audit.entries[3].details).toEqual({ reason: 'spam' });
  });

  it('suspended users get a tool error over MCP-level checks', async () => {
    const app = adminApp();
    const u = await person(app, 'alice');
    app.db.prepare('UPDATE users SET suspended_at = 1 WHERE id = ?').run(u.userId);
    expect(() => app.net.assertActive(u.userId)).toThrow(/suspended/);
  });
});

describe('LLM usage logging', () => {
  it('records tokens, latency and reported cost; errors are logged without prompts', async () => {
    const answers = [
      { ok: true, body: { choices: [{ message: { content: '{"score":0.8,"summary":"s","a_gets":"a","b_gets":"b"}' } }], usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cost: 0.00042 } } },
      { ok: false, body: { error: 'boom' } },
      { ok: false, body: { error: 'boom' } },
    ];
    const fakeFetch = (async () => {
      const a = answers.shift()!;
      return new Response(JSON.stringify(a.body), { status: a.ok ? 200 : 500 });
    }) as typeof fetch;
    const llm = new OpenAICompatibleProvider({ apiKey: 'k', baseUrl: 'http://x', model: 'z-ai/glm-5.3' }, fakeFetch);
    const app = makeApp();
    // replace the mock with the fake HTTP provider but keep the app's logger
    llm.onCall = app.llm.onCall;
    const card = { id: 'u1', role: 'r', offers: ['o'], seeks: ['s'], topics: [], language: 'en', timezone: 'UTC', past_jobs: [], exclusions: [] };
    await llm.scorePair(card, { ...card, id: 'u2' });
    await expect(llm.scorePair(card, { ...card, id: 'u3' })).rejects.toThrow();
    const rows = app.db.prepare('SELECT * FROM llm_calls ORDER BY id').all() as any[];
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({ kind: 'score', model: 'z-ai/glm-5.3', status: 'ok', prompt_tokens: 120, completion_tokens: 30, total_tokens: 150, cost_usd: 0.00042 });
    expect(rows[1]).toMatchObject({ status: 'error', cost_usd: null });
    expect(rows[1].error).toContain('500');
    expect(JSON.stringify(rows)).not.toMatch(/"k"|Bearer/);
  });

  it('MOCK calls are logged with unknown cost', async () => {
    const app = makeApp();
    await person(app, 'alice');
    await person(app, 'bob');
    await app.runRound();
    const r = app.db.prepare(`SELECT COUNT(*) AS c, SUM(cost_usd IS NULL) AS nocost FROM llm_calls WHERE provider = 'MOCK'`).get() as any;
    expect(r.c).toBeGreaterThan(0);
    expect(r.nocost).toBe(r.c);
  });
});

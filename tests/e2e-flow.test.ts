import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import fs from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { createHttpApp } from '../src/http.js';
import { MockLlmProvider } from '../src/llm/mock.js';
import { MemoryMailer } from '../src/mailer.js';
import { DAY } from '../src/util.js';
import { T0, profileFor } from './helpers.js';

/**
 * Full product scenario over real HTTP with a real MCP client and a FILE database (MOCK AI):
 * onboarding -> profile -> agent note -> round -> mutual yes -> confirmation -> contacts -> feedback,
 * then block, report, suspension, and a restart of the whole process state.
 *
 * Each step is a small named helper. When the core changes a tool (profile approval, 0-100 scale, summaries),
 * only the helper for that step needs to change, the scenario below stays readable.
 */

const ADMIN_TOKEN = 'e2e-flow-admin-token-456'; // check-repo:ignore made-up
let dir: string;
let dbFile: string;
let now = T0;
let mail: MemoryMailer;
let app: App;
let server: Server;
let base: string;
const clients: Client[] = [];

function boot() {
  mail = new MemoryMailer();
  app = createApp({
    config: { ...loadConfig({}), databasePath: dbFile, admin: { token: ADMIN_TOKEN } },
    db: openDb(dbFile),
    mailer: mail,
    llm: new MockLlmProvider(),
    clock: () => now,
  });
  const { http } = createHttpApp(app);
  return new Promise<void>((resolve) => {
    server = http.listen(0, '127.0.0.1', () => {
      base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
}

async function shutdown() {
  for (const c of clients.splice(0)) await c.close().catch(() => {});
  await new Promise((r) => server.close(r));
  app.close();
}

async function connect(token?: string): Promise<Client> {
  const client = new Client({ name: 'flow-agent', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined }),
  );
  clients.push(client);
  return client;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r: any = await c.callTool({ name, arguments: args });
  const parsed = JSON.parse(r.content[0].text);
  if (r.isError) throw Object.assign(new Error(parsed.message), { code: parsed.error });
  return parsed;
}

// ---------- steps ----------

/** Onboarding without a password: MCP connect -> email code -> token. */
async function onboard(email: string) {
  const c = await connect();
  await call(c, 'auth_email_start', { email });
  const auth = await call(c, 'auth_email_verify', { email, code: mail.lastCodeFor(email)! });
  return { c, token: auth.api_token as string, userId: auth.user_id as string };
}

async function fillProfile(c: Client, name: string, p: { role: string; offers: string[]; seeks: string[]; topics?: string[] }, prefs: Record<string, unknown> = {}) {
  // v1 onboarding: the agent drafts the profile, the human's explicit OK approves it, only then it is matched.
  const draft = await call(c, 'propose_profile', { ...profileFor(name, p) });
  expect(draft.status).toBe('draft');
  await call(c, 'approve_profile', { version: draft.version, approve: true });
  await call(c, 'set_contacts', { telegram: `@${name}_tg` });
  await call(c, 'set_meeting_prefs', { frequency: 'weekly', max_intros: 3, min_relevance: 50, ...prefs });
}

async function person(name: string, p: Parameters<typeof fillProfile>[2], prefs: Record<string, unknown> = {}) {
  const u = await onboard(`${name}@example.com`);
  await fillProfile(u.c, name, p, prefs);
  return { ...u, name };
}
type Person = Awaited<ReturnType<typeof person>>;

const candidatesOf = async (p: Person) => (await call(p.c, 'get_candidates')).candidates as any[];
const adminGet = async (p: string) => (await fetch(`${base}/admin/api${p}`, { headers: { Authorization: `Bearer ${ADMIN_TOKEN}` } })).json() as Promise<any>;
const adminPost = (p: string, body: unknown) =>
  fetch(`${base}/admin/api${p}`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN_TOKEN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

async function mutualYes(a: Person, b: Person, matchA: string, matchB: string) {
  await call(a.c, 'evaluate', { match_id: matchA, decision: 'yes', reason: 'a likes', decided_by: 'human' });
  const r = await call(b.c, 'evaluate', { match_id: matchB, decision: 'yes', reason: 'b likes', decided_by: 'human' });
  expect(r.status).toBe('mutual');
}

const GROUP_1 = {
  alice: { role: 'DeFi founder', seeks: ['investors for defi'], offers: ['defi growth traffic'], topics: ['crypto'] },
  bob: { role: 'Angel investor', seeks: ['defi growth traffic'], offers: ['investors for defi'], topics: ['crypto'] },
};
const GROUP_2 = {
  erin: { role: 'Rust lead', seeks: ['seed funding for rust'], offers: ['rust engineers hiring'], topics: ['rust'] },
  frank: { role: 'Seed fund partner', seeks: ['rust engineers hiring'], offers: ['seed funding for rust'], topics: ['rust'] },
};

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larp-e2e-'));
  dbFile = path.join(dir, 'e2e.db');
  await boot();
});
afterAll(async () => {
  await shutdown();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('product flow over HTTP with a file database', () => {
  let alice: Person, bob: Person, erin: Person, frank: Person;
  let abAlice: string, abBob: string, efErin: string, efFrank: string;

  it('onboards four agents without passwords and builds profiles', async () => {
    alice = await person('alice', GROUP_1.alice);
    bob = await person('bob', GROUP_1.bob);
    erin = await person('erin', GROUP_2.erin);
    frank = await person('frank', GROUP_2.frank);
    expect((await call(alice.c, 'whoami')).user_id).toBe(alice.userId);
    expect(alice.token).toMatch(/^an_/);
    expect((await adminGet('/overview')).users).toMatchObject({ total: 4, with_profile: 4 });
  });

  it('agent note needs the human approval before others can see it', async () => {
    const note = await call(alice.c, 'propose_agent_note', { text: Array.from({ length: 35 }, (_, i) => `hobby${i}`).join(' ') });
    expect((await call(alice.c, 'get_agent_note')).approved).toBeNull();
    await call(alice.c, 'approve_agent_note', { note_id: note.note_id, approve: true });
    expect((await call(alice.c, 'get_agent_note')).approved).toBeTruthy();
  });

  it('runs a MOCK round: pairs come from the shared pool and contacts stay hidden', async () => {
    const stats = await app.runRound();
    expect(stats).toMatchObject({ provider: 'MOCK', eligible: 4, errors: [] });
    const ca = await candidatesOf(alice);
    const cb = await candidatesOf(bob);
    expect(ca).toHaveLength(1);
    expect(cb).toHaveLength(1);
    abAlice = ca[0].match_id;
    abBob = cb[0].match_id;
    expect(abAlice).toBe(abBob);
    expect(JSON.stringify([ca, cb])).not.toMatch(/_tg|@example\.com|"Alice"|"Bob"/);
    const ce = await candidatesOf(erin);
    const cf = await candidatesOf(frank);
    efErin = ce[0].match_id;
    efFrank = cf[0].match_id;
    expect(efErin).toBe(efFrank);
  });

  it('mutual yes -> both humans confirm -> contacts open -> feedback raises reputation', async () => {
    await mutualYes(alice, bob, abAlice, abBob);
    await expect(call(alice.c, 'get_contacts', { match_id: abAlice })).rejects.toMatchObject({ code: 'not_confirmed' });
    await call(alice.c, 'confirm_intro', { match_id: abAlice, decision: 'yes', decided_by: 'human' });
    expect((await call(bob.c, 'confirm_intro', { match_id: abAlice, decision: 'yes', decided_by: 'human' })).status).toBe('confirmed');
    expect(await call(alice.c, 'get_contacts', { match_id: abAlice })).toMatchObject({ name: 'Bob', contacts: { telegram: '@bob_tg' } });
    expect(await call(bob.c, 'get_contacts', { match_id: abAlice })).toMatchObject({ name: 'Alice', contacts: { telegram: '@alice_tg' } });
    await call(alice.c, 'feedback', { match_id: abAlice, rating: 'useful' });
    const bobRep = (await adminGet(`/users/${bob.userId}`)).reputation;
    expect(bobRep).toBeCloseTo(1.05);
  });

  it('report: blocks the pair, lowers reputation, is visible to the admin and survives suspension', async () => {
    await mutualYes(erin, frank, efErin, efFrank);
    await call(frank.c, 'report', { match_id: efFrank, reason: 'asked for money in the first message' });
    const rep = await adminGet('/reports');
    expect(rep.reports).toHaveLength(1);
    expect(rep.reports[0]).toMatchObject({ target_id: erin.userId, reporter_id: frank.userId, status: 'open' });
    expect(rep.reports[0].target_reputation).toBeLessThan(1);
    expect((await adminGet('/overview')).moderation).toMatchObject({ reports_open: 1, blocks: 1 });
    await expect(call(frank.c, 'get_contacts', { match_id: efFrank })).rejects.toBeTruthy();

    expect((await adminPost(`/users/${erin.userId}/suspend`, { reason: 'confirmed spam' })).status).toBe(200);
    await expect(call(erin.c, 'get_candidates')).rejects.toMatchObject({ code: 'suspended' });
    // a suspended person can no longer use the token either
    const erinAgain = await connect(erin.token);
    await expect(call(erinAgain, 'whoami')).rejects.toMatchObject({ code: 'suspended' });
    expect((await adminPost(`/users/${erin.userId}/unsuspend`, { reason: 'mistake' })).status).toBe(200);
    expect((await call(erinAgain, 'whoami')).user_id).toBe(erin.userId);
    expect((await adminPost(`/reports/${rep.reports[0].id}/dismiss`, { note: 'handled' })).status).toBe(200);
    expect((await adminGet('/overview')).moderation.reports_open).toBe(0);
  });

  it('block: the pair never comes back, even after the second-chance period', async () => {
    const pairs = (await adminGet('/matches?limit=50')).matches.length;
    // a third person who fits bob, then bob blocks the match
    const dave = await person('dave', { role: 'Growth lead', seeks: ['investors for defi'], offers: ['defi growth traffic for startups'], topics: ['crypto'] });
    now += 8 * DAY;
    await app.runRound();
    const forBob = (await candidatesOf(bob)).find((c) => c.match_id !== abAlice);
    expect(forBob).toBeTruthy();
    expect(await call(bob.c, 'block', { match_id: forBob.match_id })).toBeTruthy();
    const m = (await adminGet(`/matches?user=${dave.userId}`)).matches.find((x: any) => x.id === forBob.match_id);
    expect(m.status).toBe('blocked');
    now += 20 * DAY;
    await app.runRound();
    const later = (await adminGet(`/matches?user=${dave.userId}`)).matches.filter((x: any) => [x.a.id, x.b.id].includes(bob.userId));
    expect(later).toHaveLength(1); // only the blocked one
    expect((await adminGet('/matches?limit=50')).matches.length).toBeGreaterThan(pairs);
  });

  it('admin funnel and KPIs reflect the whole scenario', async () => {
    const o = await adminGet('/overview');
    const f = Object.fromEntries(o.funnel.map((s: any) => [s.key, s.count]));
    expect(f.agents_yes).toBe(2);
    expect(f.humans_confirmed).toBe(1);
    expect(f.met).toBe(1);
    expect(f.useful).toBe(1);
    expect(o.llm.is_mock).toBe(true);
    const audit = (await adminGet('/audit')).entries.map((e: any) => e.action);
    expect(audit).toEqual(expect.arrayContaining(['suspend_user', 'unsuspend_user', 'dismiss_report']));
  });

  it('survives a restart: same database, same tokens, same history', async () => {
    const before = await adminGet('/overview');
    await shutdown();
    now += 60_000;
    await boot();
    const alice2 = await connect(alice.token);
    expect((await call(alice2, 'whoami')).user_id).toBe(alice.userId);
    const intros = (await call(alice2, 'get_intros')).intros;
    expect(intros.find((i: any) => i.match_id === abAlice)).toMatchObject({ status: 'confirmed' });
    const after = await adminGet('/overview');
    expect(after.users.total).toBe(before.users.total);
    expect(after.matches.candidates).toBe(before.matches.candidates);
    expect(after.matches.confirmed).toBe(before.matches.confirmed);
    expect((await adminGet('/status')).db.schema_version).toBeGreaterThanOrEqual(2);
  });
});

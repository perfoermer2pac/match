import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createHttpApp } from '../src/http.js';
import { makeApp, profileFor, words, type TestApp } from './helpers.js';

let app: TestApp;
let server: Server;
let url: string;
const clients: Client[] = [];

async function connect(token?: string): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(url), {
    requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r: any = await c.callTool({ name, arguments: args });
  const parsed = JSON.parse(r.content[0].text);
  if (r.isError) throw Object.assign(new Error(parsed.message), { code: parsed.error });
  return parsed;
}

async function agentFor(name: string, prefs: Record<string, unknown>, profileOverride?: Record<string, unknown>) {
  const c = await connect();
  const email = `${name}@example.com`;
  await call(c, 'auth_email_start', { email });
  const code = app.mail.lastCodeFor(email)!;
  const auth = await call(c, 'auth_email_verify', { email, code });
  expect(auth.api_token).toMatch(/^an_/);
  const draft = await call(c, 'propose_profile', { ...profileFor(name), ...profileOverride });
  expect(draft).toMatchObject({ status: 'draft', in_matching: false });
  expect((await call(c, 'approve_profile', { version: draft.version, approve: true })).status).toBe('approved');
  await call(c, 'set_contacts', { telegram: `@${name}_tg`, email });
  await call(c, 'set_meeting_prefs', { frequency: 'weekly', max_intros: 3, min_relevance: 50, ...prefs });
  return { c, token: auth.api_token as string, userId: auth.user_id as string };
}

beforeAll(async () => {
  app = makeApp();
  const { http } = createHttpApp(app);
  await new Promise<void>((resolve) => {
    server = http.listen(0, '127.0.0.1', () => resolve());
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(async () => {
  for (const c of clients) await c.close().catch(() => {});
  await new Promise((r) => server.close(r));
  app.close();
});

describe('end-to-end over Streamable HTTP with a real MCP client (MOCK LLM)', () => {
  it('lists the tools and refuses protected tools without login', async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    const names = tools.map((t) => t.name).sort();
    for (const n of ['auth_email_start', 'auth_email_verify', 'auth_oauth_start', 'auth_oauth_poll', 'set_profile', 'set_meeting_prefs', 'propose_agent_note', 'approve_agent_note', 'get_agent_note', 'get_candidates', 'evaluate', 'get_intros', 'confirm_intro', 'get_contacts', 'feedback', 'block', 'report', 'pause', 'resume']) {
      expect(names).toContain(n);
    }
    await expect(call(c, 'get_candidates')).rejects.toMatchObject({ code: 'unauthorized' });
    await expect(call(c, 'auth_oauth_start', { provider: 'github' })).rejects.toMatchObject({ code: 'provider_disabled' });
    expect(await call(c, 'auth_oauth_providers')).toEqual({ methods: ['email'] });
  });

  it('rejects a bad bearer token with 401', async () => {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: 'Bearer an_bad', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(res.status).toBe(401);
  });

  it('4 people: login, profiles, notes, AI round, evaluate, intros, confirm, contacts, feedback', async () => {
    const alice = await agentFor('alice', { auto_approve: false });
    const bob = await agentFor('bob', { auto_approve: true });
    const carol = await agentFor('carol', { min_relevance: 90 });
    const dave = await agentFor('dave', { min_relevance: 50 });

    // agent note: proposed, invisible, approved by the human
    const note = await call(alice.c, 'propose_agent_note', { text: `Alice climbs every weekend and bakes sourdough. ${words(30)}` });
    expect(note.status).toBe('pending');
    await expect(call(alice.c, 'propose_agent_note', { text: 'too short' })).rejects.toMatchObject({ code: 'note_word_count' });
    expect((await call(alice.c, 'get_agent_note')).approved).toBeNull();
    await call(alice.c, 'approve_agent_note', { note_id: note.note_id, approve: true });

    // profile and meeting prefs are separate tools
    expect((await call(alice.c, 'get_meeting_prefs')).min_relevance).toBe(50);
    expect((await call(alice.c, 'get_profile')).profile.seeks).toEqual(['investors for defi']);

    // AI round (MOCK provider, run by the scheduler, not by agents)
    const stats = await app.runRound();
    expect(stats.provider).toBe('MOCK');
    expect(stats.eligible).toBe(4);

    // carol wants >= 90: nobody qualifies for her
    expect((await call(carol.c, 'get_candidates')).candidates).toEqual([]);

    const aliceCands = (await call(alice.c, 'get_candidates')).candidates;
    const bobCands = (await call(bob.c, 'get_candidates')).candidates;
    const withBob = aliceCands.find((x: any) => bobCands.some((y: any) => y.match_id === x.match_id));
    expect(withBob).toBeTruthy();
    expect(withBob.candidate.company).toBeNull(); // bob has no company in this test
    expect(JSON.stringify(aliceCands)).not.toMatch(/bob_tg|bob@example\.com|"Bob"/);

    // bob sees alice's approved note on her card, right next to offers/seeks
    const bobAlice = bobCands.find((x: any) => x.match_id === withBob.match_id);
    expect(bobAlice.candidate.agent_note).toContain('climbs every weekend');
    expect(Object.keys(bobAlice.candidate).slice(0, 5)).toEqual(['role', 'company', 'offers', 'seeks', 'agent_note']);

    await call(alice.c, 'evaluate', { match_id: withBob.match_id, decision: 'yes', reason: 'investor for her round' });
    const ev = await call(bob.c, 'evaluate', { match_id: withBob.match_id, decision: 'yes', reason: 'good deal flow' });
    expect(ev.status).toBe('mutual');

    // bob has auto_approve, alice must confirm herself
    const introsAlice = (await call(alice.c, 'get_intros')).intros;
    expect(introsAlice[0]).toMatchObject({ needs_your_confirmation: true, contacts_available: false });
    expect(introsAlice[0].intro_text).toContain('You get:');
    expect((await call(bob.c, 'get_intros')).intros[0].your_confirmation).toBe('yes');
    await expect(call(alice.c, 'get_contacts', { match_id: withBob.match_id })).rejects.toMatchObject({ code: 'not_confirmed' });

    expect((await call(alice.c, 'confirm_intro', { match_id: withBob.match_id, decision: 'yes' })).status).toBe('confirmed');
    const contacts = await call(alice.c, 'get_contacts', { match_id: withBob.match_id });
    expect(contacts).toMatchObject({ name: 'Bob', contacts: { telegram: '@bob_tg', email: 'bob@example.com' } });
    expect(contacts.social_links_note).toMatch(/not verified/);

    // dave's candidate: dave says no, alice never learns why
    const daveCands = (await call(dave.c, 'get_candidates')).candidates;
    for (const m of daveCands) await call(dave.c, 'evaluate', { match_id: m.match_id, decision: 'no', reason: 'secret reason' });
    const after = JSON.stringify([await call(alice.c, 'get_candidates'), await call(alice.c, 'get_intros')]);
    expect(after).not.toContain('secret reason');

    // feedback and a new connection using the bearer token instead of session login
    const bobByToken = await connect(bob.token);
    expect((await call(bobByToken, 'whoami')).user_id).toBe(bob.userId);
    await call(bobByToken, 'feedback', { match_id: withBob.match_id, rating: 'useful' });
    expect(app.net.reputation(alice.userId)).toBeCloseTo(1.05);

    // pause/resume
    expect((await call(carol.c, 'pause')).paused).toBe(true);
    expect((await call(carol.c, 'resume')).paused).toBe(false);

    // validation errors come back as tool errors, not crashes
    await expect(call(alice.c, 'set_meeting_prefs', { min_relevance: 0.5 })).rejects.toThrow(); // 0..1 values are refused now
  });
});

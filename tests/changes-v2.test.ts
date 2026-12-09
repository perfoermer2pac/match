import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DEFAULT_OPENROUTER_MODEL, loadConfig, REMATCH_AFTER_DAYS } from '../src/config.js';
import { scrubIdentity } from '../src/core/rounds.js';
import { cardForAi, OpenAICompatibleProvider } from '../src/llm/openai.js';
import type { LlmProvider } from '../src/llm/types.js';
import { createMcpServer } from '../src/mcp/server.js';
import { DAY } from '../src/util.js';
import { makeApp, person, words } from './helpers.js';

const NOTE = `Climbs every weekend, bakes sourdough, collects vintage synthesizers and loves arguing about tokenomics design. ${words(20)}`;

describe('1. agent note is a first-class field next to offers and seeks', () => {
  it('get_profile returns it alongside offers/seeks; visible only after approval', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    let p = app.net.getProfile(a.userId)!;
    expect(p.agent_note).toBeNull();
    const n = app.net.proposeNote(a.userId, NOTE);
    p = app.net.getProfile(a.userId)!;
    expect(p.agent_note).toBeNull();
    expect(p.agent_note_pending).toBe(NOTE);
    expect(cardForAi(app.net.card(a.userId)!).about_from_agent).toBeUndefined(); // pending is not used for matching
    app.net.decideNote(a.userId, n.note_id, true);
    p = app.net.getProfile(a.userId)!;
    const keys = Object.keys(p);
    expect(keys.slice(keys.indexOf('offers'), keys.indexOf('offers') + 3)).toEqual(['offers', 'seeks', 'agent_note']);
    expect(p.agent_note).toBe(NOTE);
    const ai = cardForAi(app.net.card(a.userId)!);
    const aiKeys = Object.keys(ai);
    expect(aiKeys.slice(aiKeys.indexOf('can_give'), aiKeys.indexOf('can_give') + 3)).toEqual(['can_give', 'looking_for', 'about_from_agent']);
  });

  it('the agent note changes the AI score with the same weight as offers/seeks (MOCK)', async () => {
    const app = makeApp();
    const base = { id: 'x', role: 'r', topics: [], language: 'en', timezone: 'UTC', past_jobs: [], exclusions: [] };
    const a = { ...base, offers: ['design'], seeks: ['investors'] };
    const b = { ...base, offers: ['investors'], seeks: ['marketing'] };
    // what A gets from B. no notes: 1 * 0.8 = 80
    expect(app.mock.directional(a, b)).toBe(80);
    // identical notes: (1 + 1) / 2 * 0.8 = 80; B's side rises from 0 to (0 + 1) / 2 * 0.8 = 40
    const same = (x: typeof a) => ({ ...x, agent_note: 'loves climbing sourdough' });
    expect(app.mock.directional(same(a), same(b))).toBe(80);
    expect(app.mock.directional(same(b), same(a))).toBe(40);
    // unrelated notes pull it down: (1 + 0) / 2 * 0.8 = 40
    expect(app.mock.directional({ ...a, agent_note: 'chess' }, { ...b, agent_note: 'surfing' })).toBe(40);
    // final score = the smaller direction: one-sided value does not pass
    expect(app.mock.score(a, b)).toBe(0);
    expect(app.mock.score(same(a), same(b))).toBe(40);
  });

  it('the real-LLM prompt carries the note and tells the model to weigh it equally', async () => {
    const bodies: any[] = [];
    const fakeFetch = (async (_u: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify({ choices: [{ message: { content: '{"score":0.7,"summary":"s","a_gets":"a","b_gets":"b","ids":["p1"]}' } }] }));
    }) as typeof fetch;
    const llm = new OpenAICompatibleProvider({ apiKey: 'k', baseUrl: 'http://x', model: 'm' }, fakeFetch);
    const c = { id: 'u1', role: 'r', offers: ['o'], seeks: ['s'], topics: [], language: 'en', timezone: 'UTC', past_jobs: [], exclusions: [], agent_note: 'NOTE-A' };
    await llm.scorePair(c, { ...c, id: 'u2', agent_note: 'NOTE-B' });
    await llm.shortlist(c, [{ ...c, id: 'u2', agent_note: 'NOTE-B' }], 1);
    for (const b of bodies) {
      expect(b.messages[0].content).toMatch(/three equally important core fields/);
      expect(b.messages[1].content).toContain('NOTE-B');
    }
  });
});

describe('2. auto_approve is opt-in and widens what the agent may decide', () => {
  async function pair(prefsA: Record<string, unknown> = {}) {
    const app = makeApp();
    const a = await person(app, 'alice', prefsA);
    const b = await person(app, 'bob');
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    return { app, a, b, m };
  }

  it('defaults to off', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    expect(app.net.getPrefs(a.userId).auto_approve).toBe(false);
  });

  it('OFF: the agent cannot decide candidates or intros by itself', async () => {
    const { app, a, b, m } = await pair();
    expect(() => app.net.evaluate(a.userId, m.match_id, 'yes', '', 'agent')).toThrow(/auto_approve is off/);
    app.net.evaluate(a.userId, m.match_id, 'yes', 'human said yes', 'human');
    app.net.evaluate(b.userId, m.match_id, 'yes', '', 'human');
    expect(() => app.net.confirmIntro(a.userId, m.match_id, 'yes', 'agent')).toThrow(/auto_approve is off/);
    expect(app.net.confirmIntro(a.userId, m.match_id, 'yes', 'human').status).toBe('waiting_for_other_side');
  });

  it('ON: the agent evaluates itself and the intro is confirmed for that side', async () => {
    const { app, a, b, m } = await pair({ auto_approve: true });
    expect(app.net.evaluate(a.userId, m.match_id, 'yes', 'agent decided', 'agent').status).toBe('waiting_for_other_agent');
    app.net.evaluate(b.userId, m.match_id, 'yes', '', 'human');
    expect(app.net.getIntros(a.userId)[0].your_confirmation).toBe('yes');
  });

  it('tool descriptions spell it out', async () => {
    const app = makeApp();
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await createMcpServer(app, {}).connect(st);
    const client = new Client({ name: 't', version: '1' });
    await client.connect(ct);
    const { tools } = await client.listTools();
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.evaluate.description).toMatch(/auto_approve OFF \(default\).*decided_by="human".*auto_approve ON.*decided_by="agent"/s);
    expect(JSON.stringify(byName.set_meeting_prefs.inputSchema)).toMatch(/Opt-in, default false/);
    expect(byName.confirm_intro.inputSchema.properties).toHaveProperty('decided_by');
    expect(byName.get_candidates.description).toMatch(/company/);
    await client.close();
    expect(fs.readFileSync('README.md', 'utf8')).toMatch(/auto_approve.*по умолчанию выключен/s);
  });
});

describe('3. default model is GLM 5.3 via OpenRouter', () => {
  it('uses z-ai/glm-5.3 by default with OpenRouter', () => {
    expect(DEFAULT_OPENROUTER_MODEL).toBe('z-ai/glm-5.3');
    expect(loadConfig({ OPENROUTER_API_KEY: 'dummy' }).llm).toMatchObject({ provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'z-ai/glm-5.3' });
    expect(loadConfig({ OPENROUTER_API_KEY: 'dummy', LLM_MODEL: 'z-ai/glm-5.2' }).llm.model).toBe('z-ai/glm-5.2');
    expect(fs.readFileSync('.env.example', 'utf8')).toContain('LLM_MODEL=z-ai/glm-5.3');
  });
});

describe(`4. second chance after ${REMATCH_AFTER_DAYS} days, never after block/report`, () => {
  async function metPair() {
    const app = makeApp();
    const a = await person(app, 'alice', { auto_approve: true });
    const b = await person(app, 'bob', { auto_approve: true });
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.net.evaluate(a.userId, m.match_id, 'yes', '', 'agent');
    app.net.evaluate(b.userId, m.match_id, 'yes', '', 'agent');
    return { app, a, b, m };
  }

  it('a pair that met (confirmed intro) is never proposed again: they already know each other (12.1 q1)', async () => {
    const { app, a, b, m } = await metPair();
    expect(app.net.getIntros(a.userId)[0]).toMatchObject({ match_id: m.match_id, status: 'confirmed' });
    app.advance(14 * DAY);
    expect(app.net.canPair(a.userId, b.userId)).toBe(false);
    app.advance(60 * DAY);
    expect((await app.runRound()).matches_created).toBe(0);
  });

  it('an expired pair gets a second chance after 14 days, not before', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    const b = await person(app, 'bob');
    await app.runRound();
    app.advance(73 * 3600_000); // candidate expired unanswered
    app.net.expireStale();
    app.setNow(Date.parse('2026-11-19T00:00:00Z') + 14 * DAY - 1);
    expect(app.net.canPair(a.userId, b.userId)).toBe(false);
    app.advance(1);
    expect(app.net.canPair(a.userId, b.userId)).toBe(true);
  });

  it('a declined pair is re-matched after 14 days', async () => {
    const app = makeApp();
    const a = await person(app, 'alice');
    await person(app, 'bob');
    await app.runRound();
    const [m] = app.net.getCandidates(a.userId);
    app.net.evaluate(a.userId, m.match_id, 'no', 'not now');
    app.advance(7 * DAY);
    expect((await app.runRound()).matches_created).toBe(0);
    app.advance(7 * DAY);
    expect((await app.runRound()).matches_created).toBe(1);
  });

  it('blocked and reported pairs never come back', async () => {
    for (const action of ['block', 'report'] as const) {
      const { app, a, m } = await metPair();
      if (action === 'block') app.net.block(a.userId, m.match_id);
      else app.net.report(a.userId, m.match_id, 'spam pitch');
      app.advance(60 * DAY);
      expect((await app.runRound()).matches_created).toBe(0);
    }
  });

  it('is configurable', () => {
    expect(loadConfig({ REMATCH_AFTER_DAYS: '30' }).matching.rematchAfterDays).toBe(30);
    expect(loadConfig({}).matching.rematchAfterDays).toBe(14);
  });
});

describe('5. company on the card; AI gets every profile field except contacts', () => {
  it('passes company, past jobs, social links, exclusions, note; never contacts or the name', async () => {
    const app = makeApp();
    const a = await person(app, 'alice', {}, { role: 'DeFi founder', company: 'Yield Labs', seeks: ['investors for defi'], offers: ['defi growth traffic'], topics: ['crypto'] });
    app.net.setContacts(a.userId, { telegram: '@secret_tg', email: 'secret@example.com', phone: '+100' });
    const ai = JSON.stringify(cardForAi(app.net.card(a.userId)!));
    for (const s of ['Yield Labs', 'DeFi founder', '@alice', 'investors for defi', 'Asia/Yerevan']) expect(ai).toContain(s);
    for (const s of ['Alice', 'secret_tg', 'secret@example.com', '+100']) expect(ai).not.toContain(s);

    const b = await person(app, 'bob');
    await app.runRound();
    const [cand] = app.net.getCandidates(b.userId);
    expect(cand.candidate!.company).toBe('Yield Labs');
    expect(JSON.stringify(cand)).not.toMatch(/Alice|@alice|secret/);
  });
});

describe('AI texts on the anonymous card never reveal names or handles', () => {
  it('scrubs names and handles even if the model echoes them', async () => {
    const card = (name: string, handle: string) => ({ id: name, name, role: 'r', offers: ['x'], seeks: ['y'], topics: [], language: 'en', timezone: 'UTC', past_jobs: [], exclusions: [], social_links: [{ network: 'x', handle_or_url: handle }] });
    const a = card('TEST Anna Smith', '@anna_s');
    const b = card('Marco', 'https://x.com/marco');
    expect(scrubIdentity('Anna needs growth; Marco (@anna_s, https://x.com/marco) has it. Annabelle stays.', [a, b])).toBe(
      'this person needs growth; this person (this person, this person) has it. Annabelle stays.',
    );

    const app = makeApp();
    const leaky: LlmProvider = {
      name: 'leaky-test', isMock: true,
      shortlist: async (_s, pool) => pool.map((p) => p.id),
      scorePair: async () => ({ score: 90, score_a: 90, score_b: 95, summary: 'Alice and Bob should talk', a_gets: 'Bob (@bob) money', b_gets: 'Alice traffic' }),
      summarizeCall: async () => ({ summary: '', key_points: [], agreements: [], next_steps: [] }),
    };
    (app as any).llm = leaky;
    const { runRound } = await import('../src/core/rounds.js');
    const x = await person(app, 'alice');
    await person(app, 'bob');
    await runRound(app.net, leaky);
    const [c] = app.net.getCandidates(x.userId);
    expect(JSON.stringify(c)).not.toMatch(/Alice|Bob|@bob/);
    expect(c.why).toBe('this person and this person should talk');
  });
});

describe('7. repo hygiene', () => {
  it('.gitignore covers node_modules, .env and SQLite files', () => {
    const gi = fs.readFileSync('.gitignore', 'utf8');
    for (const line of ['node_modules/', '.env', '*.db', '!.env.example']) expect(gi).toContain(line);
  });
});

import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { OpenAICompatibleProvider } from '../src/llm/openai.js';
import type { PersonCard } from '../src/llm/types.js';

const card = (id: string, o: Partial<PersonCard> = {}): PersonCard => ({
  id, role: 'r', offers: ['a'], seeks: ['b'], topics: [], language: 'en', timezone: 'UTC', past_jobs: [], exclusions: [], ...o,
});

function fakeLlm(contents: string[]) {
  const bodies: any[] = [];
  const fn = (async (_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    const content = contents.shift() ?? '{}';
    return new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
  }) as typeof fetch;
  return { fn, bodies };
}

describe('OpenAI-compatible provider (fake HTTP, no real calls)', () => {
  it('maps shortlist keys back to ids and never sends names/contacts', async () => {
    const { fn, bodies } = fakeLlm(['```json\n{"ids":["p2","p9","p2"]}\n```']);
    const llm = new OpenAICompatibleProvider({ apiKey: 'k', baseUrl: 'http://x', model: 'm' }, fn);
    const ids = await llm.shortlist(card('usr_seeker'), [card('usr_1'), card('usr_2')], 3);
    expect(ids).toEqual(['usr_2']);
    expect(JSON.stringify(bodies[0])).not.toContain('usr_');
    expect(bodies[0].model).toBe('m');
  });

  it('clamps the score and retries once on garbage', async () => {
    const { fn } = fakeLlm(['not json', '{"score": 1.7, "summary": "s", "a_gets": "x", "b_gets": "y"}']);
    const llm = new OpenAICompatibleProvider({ apiKey: 'k', baseUrl: 'http://x', model: 'm' }, fn);
    expect(await llm.scorePair(card('a'), card('b'))).toEqual({ score: 1, summary: 's', a_gets: 'x', b_gets: 'y' });
  });
});

describe('config', () => {
  it('picks OpenRouter when only OPENROUTER_API_KEY is set, mock when nothing is set', () => {
    const c = loadConfig({ OPENROUTER_API_KEY: 'dummy' });
    expect(c.llm).toMatchObject({ provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1' });
    expect(loadConfig({}).llm.provider).toBe('mock');
    expect(loadConfig({ OPENROUTER_API_KEY: 'dummy', LLM_PROVIDER: 'mock' }).llm.provider).toBe('mock');
    expect(loadConfig({ GITHUB_CLIENT_ID: 'a' }).oauth.github).toBeUndefined(); // needs id AND secret
  });
});

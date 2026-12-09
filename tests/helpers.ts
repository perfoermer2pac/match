import { createApp, type App } from '../src/app.js';
import { startEmailLogin, verifyEmailLogin } from '../src/auth/email.js';
import { loadConfig, type Config } from '../src/config.js';
import { openDb } from '../src/db.js';
import { MockLlmProvider } from '../src/llm/mock.js';
import { MemoryMailer } from '../src/mailer.js';

export const T0 = Date.parse('2026-11-19T00:00:00Z');

export interface TestApp extends App {
  mail: MemoryMailer;
  mock: MockLlmProvider;
  advance(ms: number): void;
  setNow(ms: number): void;
}

export function makeApp(config: Partial<Config> = {}, fetchFn?: typeof fetch): TestApp {
  let now = T0;
  const mail = new MemoryMailer();
  const mock = new MockLlmProvider();
  const base = loadConfig({}); // empty env: no keys, no OAuth
  const app = createApp({
    config: { ...base, databasePath: ':memory:', ...config },
    db: openDb(':memory:'),
    mailer: mail,
    llm: mock,
    clock: () => now,
    fetch: fetchFn,
  });
  return Object.assign(app, {
    mail,
    mock,
    advance: (ms: number) => {
      now += ms;
    },
    setNow: (ms: number) => {
      now = ms;
    },
  });
}

export async function login(app: TestApp, email: string): Promise<{ userId: string; token: string }> {
  await startEmailLogin(app.db, app.mailer, email, app.clock());
  const code = app.mail.lastCodeFor(email)!;
  const r = verifyEmailLogin(app.db, email, code, app.clock());
  return { userId: r.userId, token: r.token };
}

type P = { seeks: string[]; offers: string[]; topics?: string[]; role?: string; company?: string; language?: string; exclusions?: string[] };

export const PEOPLE: Record<string, P> = {
  alice: { role: 'DeFi founder', seeks: ['investors for defi'], offers: ['defi growth traffic'], topics: ['crypto', 'climbing'] },
  bob: { role: 'Angel investor', seeks: ['defi growth traffic'], offers: ['investors for defi'], topics: ['crypto', 'climbing'] },
  carol: { role: 'Designer', seeks: ['design help'], offers: ['investors'], topics: ['crypto'] },
  dave: { role: 'Growth lead', seeks: ['investors for defi'], offers: ['defi growth traffic for startups'], topics: ['crypto', 'climbing'] },
};

export function profileFor(name: string, p: P = PEOPLE[name]) {
  return {
    name: name[0].toUpperCase() + name.slice(1),
    role: p.role ?? 'Someone',
    company: p.company,
    offers: p.offers,
    seeks: p.seeks,
    topics: p.topics ?? [],
    language: p.language ?? 'en',
    timezone: 'Asia/Yerevan',
    social_links: [{ network: 'x', handle_or_url: `@${name}` }],
    exclusions: p.exclusions ?? [],
  };
}

/** Agent drafts the profile and the human approves it (trust-in-agent channel). */
export function approvedProfile(app: TestApp, userId: string, profile: Record<string, unknown>) {
  const d = app.net.proposeProfile(userId, profile);
  app.net.decideProfile(userId, d.version, true, 'agent');
  return d.version;
}

/** Logs in, sets an approved profile + contacts + prefs. */
export async function person(app: TestApp, name: string, prefs: Record<string, unknown> = {}, p?: P) {
  const u = await login(app, `${name}@example.com`);
  approvedProfile(app, u.userId, profileFor(name, p));
  app.net.setContacts(u.userId, { telegram: `@${name}_tg` });
  app.net.setPrefs(u.userId, { min_relevance: 50, ...prefs });
  return u;
}

export function words(n: number): string {
  return Array.from({ length: n }, (_, i) => `word${i}`).join(' ');
}

import Database from 'better-sqlite3';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parseTrustProxy, toScale100 } from '../src/config.js';
import { deleteAccount } from '../src/core/account.js';
import { migrate } from '../src/db.js';
import { DAY, HOUR } from '../src/util.js';
import { login, makeApp, profileFor, type TestApp } from './helpers.js';
import { call, mcpLogin, serveMcp } from './mcp-helpers.js';

let srv: Awaited<ReturnType<typeof serveMcp>> | undefined;
afterEach(async () => {
  await srv?.close();
  srv = undefined;
});
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

describe('P1-1: a revoked or expired token also ends a session that logged in inside MCP', () => {
  it('revoke_token from another session stops the first session at once', async () => {
    const app = makeApp();
    srv = await serveMcp(app);
    const a = await mcpLogin(app, srv.connect, 'a@example.com'); // logged in by the session itself, no bearer header
    expect((await call(a.c, 'whoami')).user_id).toBe(a.userId);
    const other = await srv.connect(a.token); // a second connection with the bearer token
    const id = (await call(other, 'list_tokens')).tokens[0].token_id;
    await call(other, 'revoke_token', { token_id: id });
    await expect(call(a.c, 'whoami')).rejects.toMatchObject({ code: 'token_revoked' });
    await expect(call(a.c, 'whoami')).rejects.toMatchObject({ code: 'unauthorized' }); // the session forgot the login
    expect((await call(a.c, 'get_started')).logged_in).toBe(false);
  });

  it('an admin revocation (revoked_at in the database) stops the session', async () => {
    const app = makeApp();
    srv = await serveMcp(app);
    const a = await mcpLogin(app, srv.connect, 'a@example.com');
    app.db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ?').run(app.clock(), a.userId);
    await expect(call(a.c, 'get_profile')).rejects.toMatchObject({ code: 'token_revoked' });
  });

  it('an expired token stops the session', async () => {
    const app = makeApp({ tokenTtlDays: 1 });
    srv = await serveMcp(app);
    const a = await mcpLogin(app, srv.connect, 'a@example.com');
    expect((await call(a.c, 'whoami')).user_id).toBe(a.userId);
    app.advance(DAY + 1000);
    await expect(call(a.c, 'whoami')).rejects.toMatchObject({ code: 'token_expired' });
  });

  it('OAuth poll sessions are checked too', async () => {
    const fake = (async (url: string) => {
      if (String(url).includes('access_token')) return new Response(JSON.stringify({ access_token: 'gh' }));
      if (String(url).endsWith('/user')) return new Response(JSON.stringify({ id: 7, login: 'gh7' }));
      return new Response('[]');
    }) as typeof fetch;
    const app = makeApp({ oauth: { github: { clientId: 'id', clientSecret: 's' } } }, fake);
    srv = await serveMcp(app);
    const c = await srv.connect();
    const start = await call(c, 'auth_oauth_start', { provider: 'github' });
    await fetch(`${srv.base}/oauth/github/callback?code=x&state=${new URL(start.authorize_url).searchParams.get('state')}`);
    const done = await call(c, 'auth_oauth_poll', { login_id: start.login_id });
    expect(done.status).toBe('done');
    expect((await call(c, 'whoami')).user_id).toBe(done.user_id);
    app.db.prepare('UPDATE api_tokens SET revoked_at = ?').run(app.clock());
    await expect(call(c, 'whoami')).rejects.toMatchObject({ code: 'token_revoked' });
  });
});

describe('P1-2: linking a login method needs the owner in the browser, and never takes over another account', () => {
  function ghFetch(ident: { id: number; login: string; email?: string }) {
    return (async (url: string) => {
      if (String(url).includes('access_token')) return new Response(JSON.stringify({ access_token: 'gh' }));
      if (String(url).endsWith('/user')) return new Response(JSON.stringify({ id: ident.id, login: ident.login }));
      if (String(url).endsWith('/user/emails')) return new Response(JSON.stringify(ident.email ? [{ email: ident.email, primary: true, verified: true }] : []));
      return new Response('{}');
    }) as typeof fetch;
  }
  async function startLink(ident: { id: number; login: string; email?: string }, attackerEmail = 'attacker@example.com') {
    const app = makeApp({ oauth: { github: { clientId: 'id', clientSecret: 's' } } }, ghFetch(ident));
    srv = await serveMcp(app);
    const attacker = await mcpLogin(app, srv.connect, attackerEmail);
    const start = await call(attacker.c, 'auth_oauth_start', { provider: 'github', link_to_current_account: true });
    const state = new URL(start.authorize_url).searchParams.get('state')!;
    return { app, attacker, start, callback: () => fetch(`${srv!.base}/oauth/github/callback?code=x&state=${state}`) };
  }

  it('the redirect only shows a page naming the target account (masked); nothing is linked until the POST button', async () => {
    const { app, attacker, start, callback } = await startLink({ id: 99, login: 'victim-gh' });
    const res = await callback();
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('a***@e***.com'); // the attacker's account, masked
    expect(html).not.toContain('attacker@example.com');
    expect(html).toContain('victim-gh');
    expect(html).toContain('Link to this account');
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-frame-options')).toBe('DENY');
    expect((await call(attacker.c, 'whoami')).logins).toEqual(['email']); // GET linked nothing
    expect(await call(attacker.c, 'auth_oauth_poll', { login_id: start.login_id })).toMatchObject({ status: 'pending', waiting_for: expect.stringMatching(/confirm/) });
    expect(app.db.prepare(`SELECT COUNT(*) AS c FROM identities WHERE provider = 'github'`).get()).toEqual({ c: 0 });

    const token = /name="token" value="([^"]+)"/.exec(html)![1];
    const wrong = await fetch(`${srv!.base}/oauth/github/confirm`, { method: 'POST', headers: FORM, body: 'action=link&token=nope' });
    expect(wrong.status).toBe(400);
    const cancel = await fetch(`${srv!.base}/oauth/github/confirm`, { method: 'POST', headers: FORM, body: `action=cancel&token=${token}` });
    expect(await cancel.text()).toContain('Nothing was linked');
    expect((await call(attacker.c, 'whoami')).logins).toEqual(['email']);
    // the token is spent: pressing "link" afterwards does nothing
    const late = await fetch(`${srv!.base}/oauth/github/confirm`, { method: 'POST', headers: FORM, body: `action=link&token=${token}` });
    expect(late.status).toBe(400);
    expect(await call(attacker.c, 'auth_oauth_poll', { login_id: start.login_id })).toMatchObject({ status: 'error' });
  });

  it('the owner confirms with the button: linked, and poll says linked', async () => {
    const { attacker, start, callback } = await startLink({ id: 5, login: 'me-gh' }, 'me@example.com');
    const html = await (await callback()).text();
    const token = /name="token" value="([^"]+)"/.exec(html)![1];
    const ok = await fetch(`${srv!.base}/oauth/github/confirm`, { method: 'POST', headers: FORM, body: `action=link&token=${token}` });
    expect(ok.status).toBe(200);
    expect(await call(attacker.c, 'auth_oauth_poll', { login_id: start.login_id })).toEqual({ status: 'linked', provider: 'github' });
    expect((await call(attacker.c, 'whoami')).logins.sort()).toEqual(['email', 'github']);
    expect((await fetch(`${srv!.base}/oauth/github/confirm`, { method: 'POST', headers: FORM, body: 'action=bad&token=x' })).status).toBe(400);
  });

  it('refuses when the provider login already belongs to another account (no confirm page at all)', async () => {
    const { app, attacker, start, callback } = await startLink({ id: 77, login: 'victim-gh' });
    const victim = await login(app, 'victim@example.com');
    app.db.prepare(`INSERT INTO identities (provider, provider_user_id, user_id, handle, created_at) VALUES ('github', '77', ?, 'victim-gh', ?)`).run(victim.userId, app.clock());
    const res = await callback();
    expect(res.status).toBe(400);
    const html = await res.text();
    expect(html).toContain('already belongs to another');
    expect(html).not.toContain('Link to this account');
    expect(await call(attacker.c, 'auth_oauth_poll', { login_id: start.login_id })).toMatchObject({ status: 'error' });
  });

  it('refuses when the provider\'s verified email belongs to another account', async () => {
    const { app, attacker, callback } = await startLink({ id: 78, login: 'v', email: 'victim@example.com' });
    await login(app, 'victim@example.com'); // another account owns this email
    const res = await callback();
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('belongs to another');
    expect((await call(attacker.c, 'whoami')).logins).toEqual(['email']);
  });

  it('the same verified-email rule applies to linking by email code', async () => {
    const app = makeApp();
    srv = await serveMcp(app);
    await mcpLogin(app, srv.connect, 'victim@example.com');
    const a = await mcpLogin(app, srv.connect, 'a@example.com');
    await call(a.c, 'auth_email_start', { email: 'victim@example.com' });
    await expect(call(a.c, 'auth_email_verify', { email: 'victim@example.com', code: app.mail.lastCodeFor('victim@example.com')!, link_to_current_account: true })).rejects.toMatchObject({ code: 'identity_taken' });
  });

  it('an unconfirmed link expires', async () => {
    const { app, attacker, start, callback } = await startLink({ id: 12, login: 'x' });
    const token = /name="token" value="([^"]+)"/.exec(await (await callback()).text())![1];
    app.advance(11 * 60_000);
    const late = await fetch(`${srv!.base}/oauth/github/confirm`, { method: 'POST', headers: FORM, body: `action=link&token=${token}` });
    expect(late.status).toBe(400);
    expect(await call(attacker.c, 'auth_oauth_poll', { login_id: start.login_id })).toMatchObject({ status: 'error', error: 'confirmation expired' });
    expect((await call(attacker.c, 'whoami')).logins).toEqual(['email']);
  });
});

describe('P2-4: PROFILE_APPROVAL=link also covers the agent note', () => {
  async function setup() {
    const app = makeApp({ profileApproval: 'link' });
    srv = await serveMcp(app);
    const a = await mcpLogin(app, srv.connect, 'alice@example.com');
    const d = await call(a.c, 'propose_profile', profileFor('alice'));
    const note = await call(a.c, 'propose_agent_note', { text: Array.from({ length: 35 }, (_, i) => `climbing${i}`).join(' ') });
    const url = `${srv.base}${new URL(d.confirm_url).pathname}`;
    return { app, a, d, note, url };
  }

  it('the agent cannot approve or reject the note; the note text is on the page and the same button approves it', async () => {
    const { app, a, d, note, url } = await setup();
    await expect(call(a.c, 'approve_agent_note', { note_id: note.note_id, approve: true })).rejects.toMatchObject({ code: 'human_link_required' });
    await expect(call(a.c, 'approve_agent_note', { note_id: note.note_id, approve: false })).rejects.toMatchObject({ code: 'human_link_required' });
    await expect(call(a.c, 'approve_profile', { version: d.version, approve: true, approve_pending_note: true })).rejects.toMatchObject({ code: 'human_link_required' });
    expect(note.next).toMatch(/confirmation page/);
    expect(app.net.getNotes(a.userId).pending?.note_id).toBe(note.note_id);

    const html = await (await fetch(url)).text();
    expect(html).toContain('climbing3');
    expect(html).toContain(`name="note_id" value="${note.note_id}"`);
    const res = await fetch(url, { method: 'POST', headers: FORM, body: `action=approve&note_id=${note.note_id}` });
    expect(res.status).toBe(200);
    expect(app.net.getProfile(a.userId)!.agent_note).toContain('climbing3');
    expect(app.net.getNotes(a.userId).pending).toBeFalsy();
  });

  it('a note that changed after the page was shown is not approved unseen', async () => {
    const { app, a, note, url } = await setup();
    await fetch(url); // the human reads the page with `note`
    await call(a.c, 'propose_agent_note', { text: Array.from({ length: 36 }, (_, i) => `other${i}`).join(' ') }); // agent swaps the note
    const res = await fetch(url, { method: 'POST', headers: FORM, body: `action=approve&note_id=${note.note_id}` });
    expect(res.status).toBe(409);
    expect(await res.text()).toContain('note changed');
    expect(app.net.getProfile(a.userId)).toBeNull(); // nothing approved
  });

  it('in agent mode approve_agent_note still works', async () => {
    const app = makeApp();
    srv = await serveMcp(app);
    const a = await mcpLogin(app, srv.connect, 'alice@example.com');
    const note = await call(a.c, 'propose_agent_note', { text: Array.from({ length: 35 }, (_, i) => `word${i}`).join(' ') });
    expect(await call(a.c, 'approve_agent_note', { note_id: note.note_id, approve: true })).toMatchObject({ status: 'approved' });
  });
});

describe('P2-5: explicit trust proxy', () => {
  it('parses TRUST_PROXY', () => {
    expect(parseTrustProxy(undefined)).toBe('loopback');
    expect(parseTrustProxy('')).toBe('loopback');
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('1')).toBe(1);
    expect(parseTrustProxy('10.0.0.0/8, 127.0.0.1')).toBe('10.0.0.0/8, 127.0.0.1');
    expect(loadConfig({ TRUST_PROXY: 'false' }).trustProxy).toBe(false);
    expect(loadConfig({}).trustProxy).toBe('loopback');
  });

  async function statuses(trustProxy: boolean | string) {
    const app = makeApp({ trustProxy, ipLimits: { mcpPerMinute: 2, authEmailStartPerDay: 30, authOauthStartPerDay: 60 } });
    srv = await serveMcp(app);
    const out: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${srv.base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${i + 1}` }, body: '{}' });
      out.push(r.status);
    }
    await srv.close();
    srv = undefined;
    return out;
  }
  it('with the local proxy trusted, X-Forwarded-For separates clients; with trust off a forged header buys nothing', async () => {
    expect((await statuses('loopback')).includes(429)).toBe(false); // five different forwarded clients
    expect((await statuses(false)).filter((s) => s === 429)).toHaveLength(3); // one real address: limit hits
  });
});

describe('P2-6: delete_account removes login codes of its email', () => {
  it('email_otps rows are gone, other people\'s codes stay', async () => {
    const app = makeApp();
    const a = await login(app, 'alice@example.com');
    const { startEmailLogin } = await import('../src/auth/email.js');
    await startEmailLogin(app.db, app.mailer, 'alice@example.com', app.clock());
    await startEmailLogin(app.db, app.mailer, 'bob@example.com', app.clock());
    const count = (e: string) => (app.db.prepare('SELECT COUNT(*) AS c FROM email_otps WHERE lower(email) = ?').get(e) as any).c;
    expect(count('alice@example.com')).toBeGreaterThan(0);
    deleteAccount(app.net, a.userId, 'DELETE');
    expect(count('alice@example.com')).toBe(0);
    expect(count('bob@example.com')).toBe(1);
  });
});

describe('P2-7: the round CLI also purges expired transcripts and consents', () => {
  it('npm run round (tsx src/cli/round.ts) sweeps call data', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larp-round-'));
    const dbFile = path.join(dir, 'r.db');
    try {
      const db = new Database(dbFile);
      migrate(db);
      db.prepare("INSERT INTO call_jobs (id, match_id, status, requested_by, created_at, updated_at) VALUES ('j1', 'm1', 'done', 'u', 1, 1)").run();
      db.prepare("INSERT INTO call_transcripts (job_id, match_id, submitted_by, text, created_at, purge_at) VALUES ('j1', 'm1', 'u', 'RAW TEXT', 1, 2)").run();
      db.close();
      const out = execFileSync(process.execPath, ['--import', 'tsx', 'src/cli/round.ts'], {
        cwd: path.resolve(import.meta.dirname, '..'),
        env: { ...process.env, DATABASE_PATH: dbFile, LLM_PROVIDER: 'mock', OPENROUTER_API_KEY: '', LLM_API_KEY: '', OPENAI_API_KEY: '' },
        encoding: 'utf8',
      });
      expect(out).toContain('call_sweep');
      const check = new Database(dbFile, { readonly: true });
      expect((check.prepare('SELECT COUNT(*) AS c FROM call_transcripts').get() as any).c).toBe(0);
      check.close();
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});

describe('P2-9: toScale100 converts only fractions', () => {
  it('0.5 -> 50, 1 stays 1, whole numbers 1..100 stay', () => {
    expect(toScale100(0.5)).toBe(50);
    expect(toScale100(0.85)).toBe(85);
    expect(toScale100(1)).toBe(1);
    expect(toScale100(2)).toBe(2);
    expect(toScale100(60)).toBe(60);
    expect(toScale100(100)).toBe(100);
    expect(toScale100(0)).toBe(0);
    expect(loadConfig({ DEFAULT_MIN_RELEVANCE: '1' }).matching.defaultMinRelevance).toBe(1);
    expect(loadConfig({ DEFAULT_MIN_RELEVANCE: '0.7' }).matching.defaultMinRelevance).toBe(70);
  });
});

describe('migration 3 survives bad legacy JSON', () => {
  it('invalid JSON in a profile column becomes an empty list instead of failing the migration', () => {
    const db = new Database(':memory:');
    db.pragma('foreign_keys = ON');
    migrate(db, 2);
    const t = Date.parse('2026-11-01T00:00:00Z');
    db.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)').run('u1', 'a@x.io', t);
    db.prepare(
      `INSERT INTO profiles (user_id, name, role, company, offers, seeks, topics, language, timezone, social_links, past_jobs, exclusions, updated_at)
       VALUES ('u1', 'Ann', 'Founder', NULL, 'not json', '["b"]', '', 'en', 'UTC', '{broken', '', '[]', ?)`,
    ).run(t);
    expect(migrate(db)).toBe(3);
    const snap = db.prepare('SELECT status, data FROM profile_snapshots').get() as any;
    expect(snap.status).toBe('approved');
    expect(JSON.parse(snap.data)).toMatchObject({ name: 'Ann', offers: [], seeks: ['b'], topics: [], social_links: [], past_jobs: [], exclusions: [] });
  });
});

describe('confirm page hygiene', () => {
  it('the link confirmation page escapes the provider account name', async () => {
    const fake = (async (url: string) => {
      if (String(url).includes('access_token')) return new Response(JSON.stringify({ access_token: 'gh' }));
      if (String(url).endsWith('/user')) return new Response(JSON.stringify({ id: 3, login: '<img src=x onerror=alert(1)>' }));
      return new Response('[]');
    }) as typeof fetch;
    const app: TestApp = makeApp({ oauth: { github: { clientId: 'id', clientSecret: 's' } } }, fake);
    srv = await serveMcp(app);
    const a = await mcpLogin(app, srv.connect, 'a@example.com');
    const start = await call(a.c, 'auth_oauth_start', { provider: 'github', link_to_current_account: true });
    const html = await (await fetch(`${srv.base}/oauth/github/callback?code=x&state=${new URL(start.authorize_url).searchParams.get('state')}`)).text();
    expect(html).not.toContain('<img src=x');
    expect(html).toContain('&lt;img');
  });
  void HOUR;
});

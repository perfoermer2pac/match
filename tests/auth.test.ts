import { describe, expect, it } from 'vitest';
import { startEmailLogin, verifyEmailLogin } from '../src/auth/email.js';
import { resolveToken } from '../src/auth/tokens.js';
import { makeApp } from './helpers.js';

describe('email OTP login', () => {
  it('sends a code, rejects a wrong one, issues a working token', async () => {
    const app = makeApp();
    const r = await startEmailLogin(app.db, app.mailer, ' Alice@Example.com ', app.clock());
    expect(r.sent).toBe(true);
    const code = app.mail.lastCodeFor('alice@example.com')!;
    expect(code).toMatch(/^\d{6}$/);
    const wrong = code === '000000' ? '111111' : '000000';
    expect(() => verifyEmailLogin(app.db, 'alice@example.com', wrong, app.clock())).toThrow(/Wrong code/);
    const ok = verifyEmailLogin(app.db, 'alice@example.com', code, app.clock());
    expect(ok.isNew).toBe(true);
    expect(ok.token.startsWith('an_')).toBe(true);
    expect(resolveToken(app.db, ok.token, app.clock)).toBe(ok.userId);
    expect(resolveToken(app.db, 'an_nope', app.clock)).toBeNull();
    // token is stored hashed only
    const raw = app.db.prepare('SELECT token_hash FROM api_tokens').all() as any[];
    expect(JSON.stringify(raw)).not.toContain(ok.token);
    // code cannot be reused
    expect(() => verifyEmailLogin(app.db, 'alice@example.com', code, app.clock())).toThrow();
  });

  it('same email logs into the same account', async () => {
    const app = makeApp();
    await startEmailLogin(app.db, app.mailer, 'a@example.com', app.clock());
    const first = verifyEmailLogin(app.db, 'a@example.com', app.mail.lastCodeFor('a@example.com')!, app.clock());
    await startEmailLogin(app.db, app.mailer, 'a@example.com', app.clock());
    const second = verifyEmailLogin(app.db, 'a@example.com', app.mail.lastCodeFor('a@example.com')!, app.clock());
    expect(second.userId).toBe(first.userId);
    expect(second.isNew).toBe(false);
  });

  it('expires codes after 10 minutes and locks after 5 wrong attempts', async () => {
    const app = makeApp();
    await startEmailLogin(app.db, app.mailer, 'b@example.com', app.clock());
    const code = app.mail.lastCodeFor('b@example.com')!;
    app.advance(11 * 60_000);
    expect(() => verifyEmailLogin(app.db, 'b@example.com', code, app.clock())).toThrow(/No valid code/);

    await startEmailLogin(app.db, app.mailer, 'b@example.com', app.clock());
    const code2 = app.mail.lastCodeFor('b@example.com')!;
    const wrong = code2 === '000000' ? '111111' : '000000';
    for (let i = 0; i < 5; i++) expect(() => verifyEmailLogin(app.db, 'b@example.com', wrong, app.clock())).toThrow();
    expect(() => verifyEmailLogin(app.db, 'b@example.com', code2, app.clock())).toThrow(/Too many/);
  });

  it('limits codes per email per hour and validates email', async () => {
    const app = makeApp();
    for (let i = 0; i < 5; i++) await startEmailLogin(app.db, app.mailer, 'c@example.com', app.clock());
    await expect(startEmailLogin(app.db, app.mailer, 'c@example.com', app.clock())).rejects.toThrow(/Too many codes/);
    await expect(startEmailLogin(app.db, app.mailer, 'not-an-email', app.clock())).rejects.toThrow();
  });
});

describe('OAuth', () => {
  it('is disabled when env is not set', () => {
    const app = makeApp();
    expect(app.oauth.enabledProviders()).toEqual([]);
    for (const p of ['x', 'google', 'github']) {
      expect(() => app.oauth.start(p, app.clock())).toThrow(/not configured/);
    }
  });

  it('full GitHub flow with a fake provider: start -> callback -> poll once, links verified email', async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      calls.push(String(url));
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200, headers: { 'content-type': 'application/json' } });
      if (String(url).includes('access_token')) {
        const body = new URLSearchParams(String(init?.body));
        expect(body.get('code')).toBe('the-code');
        expect(body.get('client_secret')).toBe('gh-secret');
        expect(body.get('code_verifier')).toBeTruthy();
        return json({ access_token: 'gh-access' });
      }
      if (String(url).endsWith('/user')) return json({ id: 42, login: 'octo' });
      if (String(url).endsWith('/user/emails')) return json([{ email: 'octo@example.com', primary: true, verified: true }]);
      return new Response('nope', { status: 404 });
    }) as typeof fetch;
    const app = makeApp({ oauth: { github: { clientId: 'gh-id', clientSecret: 'gh-secret' } } }, fakeFetch);
    expect(app.oauth.enabledProviders()).toEqual(['github']);
    expect(() => app.oauth.start('x', app.clock())).toThrow(/not configured/);

    // existing email account should be linked
    const { startEmailLogin: s, verifyEmailLogin: v } = await import('../src/auth/email.js');
    await s(app.db, app.mailer, 'octo@example.com', app.clock());
    const emailUser = v(app.db, 'octo@example.com', app.mail.lastCodeFor('octo@example.com')!, app.clock());

    const start = app.oauth.start('github', app.clock());
    const url = new URL(start.authorize_url);
    expect(url.searchParams.get('client_id')).toBe('gh-id');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.searchParams.get('redirect_uri')).toBe(`${app.config.publicBaseUrl}/oauth/github/callback`);
    expect(app.oauth.poll(start.login_id, app.clock()).status).toBe('pending');

    const bad = await app.oauth.handleCallback('github', { code: 'x', state: 'wrong' }, app.clock());
    expect(bad.ok).toBe(false);
    const cb = await app.oauth.handleCallback('github', { code: 'the-code', state: url.searchParams.get('state')! }, app.clock());
    expect(cb.ok).toBe(true);
    const done = app.oauth.poll(start.login_id, app.clock());
    expect(done.status).toBe('done');
    if (done.status !== 'done') throw new Error();
    expect(done.userId).toBe(emailUser.userId);
    expect(resolveToken(app.db, done.token, app.clock)).toBe(emailUser.userId);
    expect(() => app.oauth.poll(start.login_id, app.clock())).toThrow(/already/);
    // plain token not kept after delivery
    const row = app.db.prepare('SELECT token_plain FROM oauth_logins WHERE id = ?').get(start.login_id) as any;
    expect(row.token_plain).toBeNull();
  });

  it('X uses basic auth for the token exchange', async () => {
    let authHeader = '';
    const fakeFetch = (async (url: string, init?: RequestInit) => {
      const json = (b: unknown) => new Response(JSON.stringify(b), { status: 200 });
      if (String(url).includes('oauth2/token')) {
        authHeader = (init?.headers as Record<string, string>).Authorization;
        return json({ access_token: 'x-access' });
      }
      return json({ data: { id: '777', username: 'gleb' } });
    }) as typeof fetch;
    const app = makeApp({ oauth: { x: { clientId: 'xid', clientSecret: 'xsecret' } } }, fakeFetch);
    const start = app.oauth.start('x', app.clock());
    const state = new URL(start.authorize_url).searchParams.get('state')!;
    expect((await app.oauth.handleCallback('x', { code: 'c', state }, app.clock())).ok).toBe(true);
    expect(authHeader).toBe(`Basic ${Buffer.from('xid:xsecret').toString('base64')}`);
    expect(app.oauth.poll(start.login_id, app.clock()).status).toBe('done');
  });
});

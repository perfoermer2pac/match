import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { buildInstructions } from '../src/mcp/server.js';
import { X_UNAVAILABLE_MESSAGE } from '../src/auth/oauth.js';
import { makeApp, type TestApp } from './helpers.js';
import { call, serveMcp } from './mcp-helpers.js';

let srv: Awaited<ReturnType<typeof serveMcp>> | undefined;
afterEach(async () => {
  await srv?.close();
  srv = undefined;
});

const allOauth = {
  github: { clientId: 'gh-id', clientSecret: 'gh-secret' },
  google: { clientId: 'g-id', clientSecret: 'g-secret' },
  x: { clientId: 'x-id', clientSecret: 'x-secret' },
};

async function setup(config: Record<string, unknown> = {}, fetchFn?: typeof fetch) {
  const app: TestApp = makeApp(config as any, fetchFn);
  srv = await serveMcp(app);
  return { app, connect: srv.connect, base: srv.base };
}

describe('AUTH_EMAIL_ENABLED', () => {
  it('defaults to enabled and is turned off only by false/0/off/no', () => {
    expect(loadConfig({}).emailLoginEnabled).toBe(true);
    expect(loadConfig({ AUTH_EMAIL_ENABLED: 'true' }).emailLoginEnabled).toBe(true);
    for (const v of ['false', '0', 'off', 'no', 'FALSE']) expect(loadConfig({ AUTH_EMAIL_ENABLED: v }).emailLoginEnabled).toBe(false);
  });

  it('default behaviour is unchanged: email is offered everywhere', async () => {
    const { connect, base } = await setup({ oauth: allOauth });
    const c = await connect();
    expect((await call(c, 'auth_methods')).methods.map((m: any) => m.method)).toEqual(['email', 'github', 'google', 'x']);
    expect((await call(c, 'auth_oauth_providers')).methods).toEqual(['email', 'github', 'google', 'x']);
    expect((await call(c, 'get_started')).login_methods.map((m: any) => m.method)).toContain('email');
    expect((await (await fetch(`${base}/health`)).json()).login_methods).toEqual(['email', 'github', 'google', 'x']);
    expect(c.getInstructions()).toMatch(/email code \(auth_email_start/);
  });

  it('disabled: email is not offered in auth_methods / auth_oauth_providers / get_started / health / instructions', async () => {
    const { connect, base } = await setup({ oauth: allOauth, emailLoginEnabled: false });
    const c = await connect();
    expect((await call(c, 'auth_methods')).methods.map((m: any) => m.method)).toEqual(['github', 'google', 'x']);
    expect((await call(c, 'auth_oauth_providers')).methods).toEqual(['github', 'google', 'x']);
    expect((await call(c, 'get_started')).login_methods.map((m: any) => m.method)).toEqual(['github', 'google', 'x']);
    expect((await (await fetch(`${base}/health`)).json()).login_methods).toEqual(['github', 'google', 'x']);
    const instr = c.getInstructions()!;
    expect(instr).not.toMatch(/auth_email_start|email code/);
    expect(instr).toMatch(/OAuth \(auth_oauth_start/);
    const tools = (await c.listTools()).tools;
    for (const n of ['auth_email_start', 'auth_email_verify']) {
      expect(tools.find((t) => t.name === n)!.description).toMatch(/Disabled on this server/);
    }
    expect(tools.find((t) => t.name === 'auth_methods')!.description).not.toMatch(/Email is always on/);
  });

  it('disabled: auth_email_start / auth_email_verify return a clear error pointing to GitHub, Google, X', async () => {
    const { app, connect } = await setup({ oauth: allOauth, emailLoginEnabled: false });
    const c = await connect();
    for (const [tool, args] of [
      ['auth_email_start', { email: 'a@example.com' }],
      ['auth_email_verify', { email: 'a@example.com', code: '123456' }],
    ] as const) {
      await expect(call(c, tool, args)).rejects.toMatchObject({
        code: 'email_login_disabled',
        message: expect.stringMatching(/Email login is disabled.*github, google, x/),
      });
    }
    expect(app.mail.lastCodeFor('a@example.com')).toBeUndefined();
  });

  it('buildInstructions keeps the original text when email is enabled', () => {
    expect(buildInstructions(true)).toBe(buildInstructions());
    expect(buildInstructions(false)).not.toBe(buildInstructions(true));
  });
});

describe('X login failures caused by X API access/credits', () => {
  async function xLogin(fetchFn: typeof fetch, provider = 'x') {
    const { connect, base } = await setup({ oauth: allOauth }, fetchFn);
    const c = await connect();
    const start = await call(c, 'auth_oauth_start', { provider });
    const state = new URL(start.authorize_url).searchParams.get('state')!;
    const cb = await fetch(`${base}/oauth/${provider}/callback?code=abc&state=${state}`);
    const html = await cb.text();
    const poll = await call(c, 'auth_oauth_poll', { login_id: start.login_id });
    return { cb, html, poll };
  }

  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { 'content-type': 'application/json' } });

  for (const status of [401, 402, 403, 429]) {
    it(`token exchange HTTP ${status}: clear message on the callback page and in auth_oauth_poll`, async () => {
      const fake = (async (url: string) => {
        if (String(url).includes('/oauth2/token')) return json({ title: 'no credits' }, status);
        return json({ data: { id: '1', username: 'u' } });
      }) as typeof fetch;
      const { cb, html, poll } = await xLogin(fake);
      expect(cb.status).toBe(400);
      expect(html).toContain(X_UNAVAILABLE_MESSAGE);
      expect(poll).toEqual({ status: 'error', error: X_UNAVAILABLE_MESSAGE });
    });

    it(`/2/users/me HTTP ${status}: clear message on the callback page and in auth_oauth_poll`, async () => {
      const fake = (async (url: string) => {
        if (String(url).includes('/oauth2/token')) return json({ access_token: 'tok' });
        return json({ title: 'no credits' }, status);
      }) as typeof fetch;
      const { cb, html, poll } = await xLogin(fake);
      expect(cb.status).toBe(400);
      expect(html).toContain(X_UNAVAILABLE_MESSAGE);
      expect(poll).toEqual({ status: 'error', error: X_UNAVAILABLE_MESSAGE });
    });
  }

  it('other X failures keep the technical message', async () => {
    const fake = (async (url: string) => {
      if (String(url).includes('/oauth2/token')) return json({ access_token: 'tok' });
      return json({}, 500);
    }) as typeof fetch;
    const { poll } = await xLogin(fake);
    expect(poll).toEqual({ status: 'error', error: 'Login failed: userinfo HTTP 500' });
  });

  it('GitHub failures are not rewritten to the X message', async () => {
    const fake = (async () => json({}, 403)) as typeof fetch;
    const { html, poll } = await xLogin(fake, 'github');
    expect(html).not.toContain(X_UNAVAILABLE_MESSAGE);
    expect(poll.status).toBe('error');
    expect(poll.error).not.toBe(X_UNAVAILABLE_MESSAGE);
  });

  it('successful X login still works', async () => {
    const fake = (async (url: string) => {
      if (String(url).includes('/oauth2/token')) return json({ access_token: 'tok' });
      return json({ data: { id: '77', username: 'gleb' } });
    }) as typeof fetch;
    const { cb, poll } = await xLogin(fake);
    expect(cb.status).toBe(200);
    expect(poll.status).toBe('done');
  });
});

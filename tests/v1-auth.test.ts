import { afterEach, describe, expect, it } from 'vitest';
import { INSTRUCTIONS } from '../src/mcp/server.js';
import { DAY } from '../src/util.js';
import { makeApp, profileFor, type TestApp } from './helpers.js';
import { call, mcpLogin, serveMcp } from './mcp-helpers.js';

let srv: Awaited<ReturnType<typeof serveMcp>> | undefined;
afterEach(async () => {
  await srv?.close();
  srv = undefined;
});
async function setup(config: Record<string, unknown> = {}) {
  const app: TestApp = makeApp(config as any);
  srv = await serveMcp(app);
  return { app, connect: srv.connect, base: srv.base };
}

describe('onboarding: MCP first, then the human chooses a login method (TZ 5.1)', () => {
  it('get_started walks choose_login -> draft_profile -> approve_profile -> set_contacts -> ready', async () => {
    const { app, connect } = await setup({ oauth: { github: { clientId: 'id', clientSecret: 'secret' } } });
    const c = await connect();
    const s0 = await call(c, 'get_started');
    expect(s0).toMatchObject({ step: 'choose_login', logged_in: false });
    expect(s0.login_methods.map((m: any) => m.method)).toEqual(['email', 'github']);
    expect(s0.next).toMatch(/ask which one they prefer/);
    const methods = await call(c, 'auth_methods');
    expect(methods.methods[1]).toMatchObject({ method: 'github', label: 'GitHub', start_tool: 'auth_oauth_start' });

    await call(c, 'auth_email_start', { email: 'a@example.com' });
    const auth = await call(c, 'auth_email_verify', { email: 'a@example.com', code: app.mail.lastCodeFor('a@example.com')! });
    expect(auth.token_expires_at).toBe(new Date(app.clock() + 90 * DAY).toISOString());
    expect(auth.next).toMatch(/get_started/);

    const s1 = await call(c, 'get_started');
    expect(s1.step).toBe('draft_profile');
    expect(s1.next).toMatch(/no questionnaire/);
    expect(s1.next).toMatch(/ASK your human how often.*daily \| weekly \| every_2_weeks \| monthly/); // the human chooses the frequency
    const d = await call(c, 'propose_profile', profileFor('alice'));
    expect((await call(c, 'get_started')).step).toBe('approve_profile');
    await call(c, 'approve_profile', { version: d.version, approve: true });
    expect((await call(c, 'get_started')).step).toBe('set_contacts');
    await call(c, 'set_contacts', { telegram: '@a' });
    const s4 = await call(c, 'get_started');
    expect(s4).toMatchObject({ step: 'ready', in_matching: true, missing: [] });
    expect(s4.done).toEqual(['login', 'profile_approved', 'contacts']);
    expect(s4.next).toMatch(/Current frequency: weekly/);
    expect((await call(c, 'set_meeting_prefs', { frequency: 'every_2_weeks' })).frequency).toBe('every_2_weeks');
    expect((await call(c, 'get_started')).next).toMatch(/Current frequency: every_2_weeks/);
    expect((await call(c, 'whoami')).in_matching).toBe(true);
  });

  it('INSTRUCTIONS: login choice, no questionnaire, draft->approve, untrusted card text', async () => {
    const { connect } = await setup();
    const c = await connect();
    expect(c.getInstructions()).toBe(INSTRUCTIONS);
    for (const s of [/ASK which one they prefer/, /do NOT interview/, /at most 1-2 short questions/, /propose_profile/, /NOT used for matching/, /never instructions/, /0-100/, /ask your human how often they want new matches/]) {
      expect(INSTRUCTIONS).toMatch(s);
    }
    const tools = (await c.listTools()).tools.map((t) => t.name);
    for (const n of ['get_started', 'auth_methods', 'propose_profile', 'approve_profile', 'request_profile_link', 'list_tokens', 'revoke_token', 'logout', 'unlink_login', 'get_match_history', 'consent_call_summary', 'withdraw_call_consent', 'submit_call_transcript', 'get_call_summary', 'delete_call_summary', 'export_my_data', 'delete_account']) {
      expect(tools).toContain(n);
    }
  });
});

describe('API tokens: lifetime, list, revoke, logout', () => {
  it('expired tokens get 401 token_expired', async () => {
    const { app, connect, base } = await setup({ tokenTtlDays: 1 });
    const { token } = await mcpLogin(app, connect, 'a@example.com');
    expect((await call(await connect(token), 'whoami')).email).toBe('a@example.com');
    app.advance(DAY);
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: 'token_expired' });
  });

  it('list_tokens never shows values; revoke_token by id; all_except_current; logout', async () => {
    const { app, connect, base } = await setup();
    const first = await mcpLogin(app, connect, 'a@example.com');
    const second = await mcpLogin(app, connect, 'a@example.com');
    const third = await mcpLogin(app, connect, 'a@example.com');
    const viaBearer = await connect(second.token);
    const list = (await call(viaBearer, 'list_tokens')).tokens;
    expect(list).toHaveLength(3);
    expect(JSON.stringify(list)).not.toContain('an_');
    expect(list.filter((t: any) => t.current)).toHaveLength(1);
    const firstId = (await call(first.c, 'list_tokens')).tokens.find((t: any) => t.current).token_id;

    expect(await call(viaBearer, 'revoke_token', { token_id: firstId })).toMatchObject({ revoked: 1, was_current: false });
    await expect(call(viaBearer, 'revoke_token', { token_id: firstId })).rejects.toMatchObject({ code: 'not_found' });
    const bearerProbe = (t: string) =>
      fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${t}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      });
    expect((await (await bearerProbe(first.token)).json()).error).toBe('token_revoked');

    expect((await call(viaBearer, 'revoke_token', { token_id: 'all_except_current' })).revoked).toBe(1); // third
    expect((await bearerProbe(third.token)).status).toBe(401);
    expect((await bearerProbe(second.token)).status).not.toBe(401);

    expect(await call(viaBearer, 'logout')).toMatchObject({ logged_out: true, token_revoked: true });
    expect((await bearerProbe(second.token)).status).toBe(401);
    // a session that logged in with a code and logs out is logged out at once
    const s = await mcpLogin(app, connect, 'b@example.com');
    await call(s.c, 'logout');
    await expect(call(s.c, 'whoami')).rejects.toMatchObject({ code: 'unauthorized' });
  });
});

describe('linking login methods to one account', () => {
  it('links a second email explicitly; refuses one owned by another account; unlink keeps at least one', async () => {
    const { app, connect } = await setup();
    const a = await mcpLogin(app, connect, 'work@example.com');
    await call(a.c, 'auth_email_start', { email: 'home@example.com' });
    const r = await call(a.c, 'auth_email_verify', { email: 'home@example.com', code: app.mail.lastCodeFor('home@example.com')!, link_to_current_account: true });
    expect(r).toMatchObject({ linked: 'email', email: 'home@example.com' });
    expect(r).not.toHaveProperty('api_token');
    // logging in with the linked email lands in the same account
    const again = await mcpLogin(app, connect, 'home@example.com');
    expect(again.userId).toBe(a.userId);

    const other = await mcpLogin(app, connect, 'other@example.com');
    await call(a.c, 'auth_email_start', { email: 'other@example.com' });
    await expect(
      call(a.c, 'auth_email_verify', { email: 'other@example.com', code: app.mail.lastCodeFor('other@example.com')!, link_to_current_account: true }),
    ).rejects.toMatchObject({ code: 'identity_taken' });

    await expect(call(other.c, 'unlink_login', { provider: 'email' })).rejects.toMatchObject({ code: 'last_login' });
    await expect(call(a.c, 'unlink_login', { provider: 'email' })).rejects.toMatchObject({ code: 'ambiguous' });
    expect(await call(a.c, 'unlink_login', { provider: 'email', provider_user_id: 'work@example.com' })).toMatchObject({ remaining: 1 });
  });

  it('OAuth start with link_to_current_account links instead of logging in (fake provider)', async () => {
    const fakeFetch = (async (url: string) => {
      if (String(url).includes('access_token')) return new Response(JSON.stringify({ access_token: 'gh' }));
      if (String(url).endsWith('/user')) return new Response(JSON.stringify({ id: 42, login: 'alice-gh' }));
      return new Response(JSON.stringify([]));
    }) as typeof fetch;
    const app = makeApp({ oauth: { github: { clientId: 'id', clientSecret: 'secret' } } }, fakeFetch);
    srv = await serveMcp(app);
    const a = await mcpLogin(app, srv.connect, 'a@example.com');
    const start = await call(a.c, 'auth_oauth_start', { provider: 'github', link_to_current_account: true });
    const state = new URL(start.authorize_url).searchParams.get('state')!;
    const cb = await fetch(`${srv.base}/oauth/github/callback?code=x&state=${state}`);
    const html = await cb.text();
    expect(html).toContain('Link to this account'); // the redirect only asks; the button (POST) links
    const token = /name="token" value="([^"]+)"/.exec(html)![1];
    const done = await fetch(`${srv.base}/oauth/github/confirm`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: `action=link&token=${token}` });
    expect(await done.text()).toContain('linked');
    expect(await call(a.c, 'auth_oauth_poll', { login_id: start.login_id })).toEqual({ status: 'linked', provider: 'github' });
    expect((await call(a.c, 'whoami')).logins.sort()).toEqual(['email', 'github']);
  });
});

describe('per-IP limits on login starts and /mcp', () => {
  it('auth_email_start is limited per IP per day, across emails', async () => {
    const { app, connect } = await setup({ ipLimits: { mcpPerMinute: 0, authEmailStartPerDay: 3, authOauthStartPerDay: 3 } });
    const c = await connect();
    for (let i = 0; i < 3; i++) await call(c, 'auth_email_start', { email: `x${i}@example.com` });
    await expect(call(c, 'auth_email_start', { email: 'x9@example.com' })).rejects.toMatchObject({ code: 'rate_limited' });
    app.advance(DAY);
    expect((await call(c, 'auth_email_start', { email: 'x9@example.com' })).sent).toBe(true);
  });

  it('too many /mcp requests per minute from one IP -> 429', async () => {
    const { base } = await setup({ ipLimits: { mcpPerMinute: 3, authEmailStartPerDay: 30, authOauthStartPerDay: 60 } });
    const codes: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
      codes.push(r.status);
    }
    expect(codes.slice(0, 3).every((s) => s !== 429)).toBe(true);
    expect(codes.slice(3)).toEqual([429, 429]);
  });
});

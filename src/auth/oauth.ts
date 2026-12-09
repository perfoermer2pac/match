import crypto from 'node:crypto';
import type { Config, OAuthClientConfig, OAuthProviderId } from '../config.js';
import type { DB } from '../db.js';
import { AppError } from '../errors.js';
import { newId, sha256 } from '../util.js';
import { assertLinkable, describeAccount, issueToken, linkIdentity, upsertUserForIdentity, type ExternalIdentity } from './tokens.js';

/** Shown to the human and the agent when X refuses the login because of its API access/credits (pay-per-use, 401/402/403/429). */
export const X_UNAVAILABLE_MESSAGE = 'Вход через X сейчас недоступен, войди через GitHub или Google';
const X_UNAVAILABLE_STATUSES = new Set([401, 402, 403, 429]);

class ProviderHttpError extends Error {
  constructor(
    readonly step: 'userinfo' | 'token',
    readonly status: number,
  ) {
    super(`${step} HTTP ${status}`);
  }
}

function xUnavailable(provider: string, status: number): boolean {
  return provider === 'x' && X_UNAVAILABLE_STATUSES.has(status);
}

const LOGIN_TTL_MS = 10 * 60_000;
const CONFIRM_TTL_MS = 10 * 60_000;
type Fetch = typeof fetch;

export interface ProviderSpec {
  id: OAuthProviderId;
  authorizeUrl: string;
  tokenUrl: string;
  scope: string;
  /** X wants client credentials as HTTP Basic, others in the form body. */
  basicAuth: boolean;
  fetchIdentity(accessToken: string, fetchFn: Fetch): Promise<ExternalIdentity>;
}

async function getJson(fetchFn: Fetch, url: string, token: string): Promise<any> {
  const res = await fetchFn(url, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': 'agent-net' },
  });
  if (!res.ok) throw new ProviderHttpError('userinfo', res.status);
  return res.json();
}

export const PROVIDERS: Record<OAuthProviderId, ProviderSpec> = {
  github: {
    id: 'github',
    authorizeUrl: 'https://github.com/login/oauth/authorize',
    tokenUrl: 'https://github.com/login/oauth/access_token',
    scope: 'read:user user:email',
    basicAuth: false,
    async fetchIdentity(token, fetchFn) {
      const user = await getJson(fetchFn, 'https://api.github.com/user', token);
      let email: string | undefined;
      let verified = false;
      try {
        const emails = (await getJson(fetchFn, 'https://api.github.com/user/emails', token)) as any[];
        const primary = emails.find((e) => e.primary && e.verified);
        if (primary) {
          email = primary.email;
          verified = true;
        }
      } catch {
        /* email scope may be denied: fine */
      }
      return { provider: 'github', providerUserId: String(user.id), handle: user.login, email, emailVerified: verified };
    },
  },
  google: {
    id: 'google',
    authorizeUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
    tokenUrl: 'https://oauth2.googleapis.com/token',
    scope: 'openid email profile',
    basicAuth: false,
    async fetchIdentity(token, fetchFn) {
      const u = await getJson(fetchFn, 'https://openidconnect.googleapis.com/v1/userinfo', token);
      return { provider: 'google', providerUserId: String(u.sub), email: u.email, emailVerified: u.email_verified === true, handle: u.name };
    },
  },
  x: {
    id: 'x',
    authorizeUrl: 'https://x.com/i/oauth2/authorize',
    tokenUrl: 'https://api.x.com/2/oauth2/token',
    scope: 'users.read tweet.read',
    basicAuth: true,
    async fetchIdentity(token, fetchFn) {
      const u = await getJson(fetchFn, 'https://api.x.com/2/users/me', token);
      return { provider: 'x', providerUserId: String(u.data.id), handle: u.data.username };
    },
  },
};

export class OAuthService {
  constructor(
    private db: DB,
    private config: Config,
    private fetchFn: Fetch = fetch,
  ) {}

  /** Login methods offered to agents and in /health: email (unless AUTH_EMAIL_ENABLED=false) + configured OAuth providers. */
  loginMethods(): string[] {
    return [...(this.config.emailLoginEnabled === false ? [] : ['email']), ...this.enabledProviders()];
  }

  enabledProviders(): OAuthProviderId[] {
    return (Object.keys(PROVIDERS) as OAuthProviderId[]).filter((p) => !!this.config.oauth[p]);
  }

  redirectUri(provider: OAuthProviderId): string {
    return `${this.config.publicBaseUrl}/oauth/${provider}/callback`;
  }

  private client(provider: string): { spec: ProviderSpec; client: OAuthClientConfig } {
    const spec = PROVIDERS[provider as OAuthProviderId];
    const client = spec ? this.config.oauth[spec.id] : undefined;
    if (!spec || !client) {
      throw new AppError(
        'provider_disabled',
        `Login via "${provider}" is not configured on this server. Enabled: ${this.loginMethods().join(', ') || 'none'}.`,
      );
    }
    return { spec, client };
  }

  /** linkUserId: attach this login to an account that is already logged in instead of logging in. */
  start(provider: string, now: number, linkUserId?: string) {
    const { spec, client } = this.client(provider);
    const loginId = newId('login');
    const state = crypto.randomBytes(24).toString('base64url');
    const verifier = crypto.randomBytes(32).toString('base64url');
    const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
    this.db
      .prepare(
        `INSERT INTO oauth_logins (id, state, provider, code_verifier, status, created_at, expires_at, link_user_id)
         VALUES (?, ?, ?, ?, 'pending', ?, ?, ?)`,
      )
      .run(loginId, state, spec.id, verifier, now, now + LOGIN_TTL_MS, linkUserId ?? null);
    const url = new URL(spec.authorizeUrl);
    url.search = new URLSearchParams({
      response_type: 'code',
      client_id: client.clientId,
      redirect_uri: this.redirectUri(spec.id),
      scope: spec.scope,
      state,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    }).toString();
    return { login_id: loginId, provider: spec.id, authorize_url: url.toString(), expires_in_seconds: LOGIN_TTL_MS / 1000 };
  }

  /** Handles the browser redirect. Returns a short status for the HTML page. */
  async handleCallback(provider: string, params: { code?: string; state?: string; error?: string }, now: number) {
    const login = this.db.prepare('SELECT * FROM oauth_logins WHERE state = ?').get(params.state ?? '') as any;
    if (!login || login.provider !== provider) return { ok: false, message: 'Unknown or mismatched login. Start again from your agent.' };
    if (login.status !== 'pending') return { ok: false, message: 'This login was already used.' };
    const fail = (msg: string) => {
      this.db.prepare(`UPDATE oauth_logins SET status = 'error', error = ? WHERE id = ?`).run(msg, login.id);
      return { ok: false, message: msg };
    };
    if (login.expires_at < now) return fail('Login expired. Start again from your agent.');
    if (params.error || !params.code) return fail(`Provider returned: ${params.error ?? 'no code'}`);

    try {
      const { spec, client } = this.client(provider);
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code: params.code,
        redirect_uri: this.redirectUri(spec.id),
        code_verifier: login.code_verifier,
        client_id: client.clientId,
      });
      const headers: Record<string, string> = { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' };
      if (spec.basicAuth) {
        headers.Authorization = `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`;
      } else {
        body.set('client_secret', client.clientSecret);
      }
      const res = await this.fetchFn(spec.tokenUrl, { method: 'POST', headers, body });
      const tok = (await res.json().catch(() => ({}))) as any;
      if (!res.ok || !tok.access_token) {
        if (!res.ok && xUnavailable(provider, res.status)) return fail(X_UNAVAILABLE_MESSAGE);
        return fail(`Token exchange failed (HTTP ${res.status}).`);
      }
      const ident = await spec.fetchIdentity(tok.access_token, this.fetchFn);
      if (login.link_user_id) {
        // Linking is NOT done on the redirect: whoever opens this URL is not necessarily the owner of the account
        // (the link can be forwarded to someone else). The browser must confirm explicitly, seeing which account it is.
        try {
          assertLinkable(this.db, login.link_user_id, ident);
        } catch (e) {
          return fail((e as Error).message);
        }
        const confirmToken = crypto.randomBytes(24).toString('base64url');
        const expires = now + CONFIRM_TTL_MS;
        this.db
          .prepare(`UPDATE oauth_logins SET status = 'awaiting_confirm', link_ident = ?, confirm_hash = ?, expires_at = ? WHERE id = ?`)
          .run(JSON.stringify(ident), sha256(confirmToken), expires, login.id);
        return {
          ok: true,
          message: 'Waiting for your confirmation.',
          confirm: { provider, confirm_token: confirmToken, provider_account: ident.handle || ident.email || ident.providerUserId, target: describeAccount(this.db, login.link_user_id) },
        };
      }
      const { userId } = upsertUserForIdentity(this.db, ident, now);
      const apiToken = issueToken(this.db, userId, now, this.config.tokenTtlDays ?? 90, `${provider} login`);
      this.db.prepare(`UPDATE oauth_logins SET status = 'done', user_id = ?, token_plain = ? WHERE id = ?`).run(userId, apiToken, login.id);
      return { ok: true, message: 'Signed in. Go back to your agent, it will pick up the login.' };
    } catch (e) {
      if (e instanceof ProviderHttpError && xUnavailable(provider, e.status)) return fail(X_UNAVAILABLE_MESSAGE);
      return fail(`Login failed: ${(e as Error).message}`);
    }
  }

  /** The human pressed the button on the confirmation page (POST). Re-checks everything, then links. */
  confirmLink(provider: string, confirmToken: string, approve: boolean, now: number): { ok: boolean; message: string } {
    const login = this.db.prepare(`SELECT * FROM oauth_logins WHERE confirm_hash = ? AND provider = ?`).get(sha256(confirmToken || ''), provider) as any;
    if (!login || login.status !== 'awaiting_confirm') return { ok: false, message: 'This confirmation is not valid or was already used.' };
    if (login.expires_at < now) {
      this.db.prepare(`UPDATE oauth_logins SET status = 'error', error = 'confirmation expired', link_ident = NULL, confirm_hash = NULL WHERE id = ?`).run(login.id);
      return { ok: false, message: 'The confirmation expired. Start again from your agent.' };
    }
    if (!approve) {
      this.db.prepare(`UPDATE oauth_logins SET status = 'error', error = 'cancelled by the person in the browser', link_ident = NULL, confirm_hash = NULL WHERE id = ?`).run(login.id);
      return { ok: true, message: 'Cancelled. Nothing was linked.' };
    }
    try {
      linkIdentity(this.db, login.link_user_id, JSON.parse(login.link_ident), now);
    } catch (e) {
      this.db.prepare(`UPDATE oauth_logins SET status = 'error', error = ?, link_ident = NULL, confirm_hash = NULL WHERE id = ?`).run((e as Error).message, login.id);
      return { ok: false, message: (e as Error).message };
    }
    this.db.prepare(`UPDATE oauth_logins SET status = 'done', user_id = ?, link_ident = NULL, confirm_hash = NULL WHERE id = ?`).run(login.link_user_id, login.id);
    return { ok: true, message: 'Login method linked to the account. Go back to your agent.' };
  }

  /** Agent polls this after the human opened authorize_url. Token is handed out exactly once. */
  poll(loginId: string, now: number) {
    const login = this.db.prepare('SELECT * FROM oauth_logins WHERE id = ?').get(loginId) as any;
    if (!login) throw new AppError('not_found', 'Unknown login_id.');
    if (login.status === 'pending' || login.status === 'awaiting_confirm') {
      if (login.expires_at < now) return { status: 'expired' as const };
      return login.status === 'pending' ? { status: 'pending' as const } : { status: 'pending' as const, waiting_for: 'the human to confirm the link in the browser' };
    }
    if (login.status === 'error') return { status: 'error' as const, error: login.error as string };
    if (login.status === 'delivered') throw new AppError('already_delivered', 'Token for this login was already handed out.');
    this.db.prepare(`UPDATE oauth_logins SET status = 'delivered', token_plain = NULL WHERE id = ?`).run(login.id);
    if (login.link_user_id) return { status: 'linked' as const, userId: login.user_id as string, provider: login.provider as string };
    return { status: 'done' as const, userId: login.user_id as string, token: login.token_plain as string };
  }
}

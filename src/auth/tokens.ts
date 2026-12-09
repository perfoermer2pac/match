import crypto from 'node:crypto';
import type { DB } from '../db.js';
import { AppError } from '../errors.js';
import { DAY, iso, newId, sha256, type Clock } from '../util.js';

/** Default lifetime of an API token; overridden by API_TOKEN_TTL_DAYS. */
export const DEFAULT_TOKEN_TTL_DAYS = 90;

/** Public, non-secret id of a token (derived from its hash), used to list and revoke tokens. */
export function tokenIdOf(tokenHash: string): string {
  return `tok_${tokenHash.slice(0, 12)}`;
}

/** Issues an API token. Only its sha256 is stored; the plain value is returned once. */
export function issueToken(db: DB, userId: string, now: number, ttlDays = DEFAULT_TOKEN_TTL_DAYS, label?: string): string {
  const token = `an_${crypto.randomBytes(32).toString('base64url')}`;
  db.prepare('INSERT INTO api_tokens (token_hash, user_id, created_at, expires_at, label) VALUES (?, ?, ?, ?, ?)').run(
    sha256(token),
    userId,
    now,
    now + ttlDays * DAY,
    label ?? null,
  );
  return token;
}

export type TokenCheck = { ok: true; userId: string; tokenHash: string } | { ok: false; reason: 'invalid' | 'revoked' | 'expired' };

export function checkToken(db: DB, token: string, clock: Clock): TokenCheck {
  if (!token.startsWith('an_')) return { ok: false, reason: 'invalid' };
  const hash = sha256(token);
  const row = db.prepare('SELECT user_id, revoked_at, expires_at FROM api_tokens WHERE token_hash = ?').get(hash) as
    | { user_id: string; revoked_at: number | null; expires_at: number | null }
    | undefined;
  if (!row) return { ok: false, reason: 'invalid' };
  if (row.revoked_at) return { ok: false, reason: 'revoked' };
  const now = clock();
  if (row.expires_at != null && row.expires_at <= now) return { ok: false, reason: 'expired' };
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?').run(now, hash);
  return { ok: true, userId: row.user_id, tokenHash: hash };
}

/** Same check for a token whose hash a session already holds (a login made inside the MCP session). */
export function checkTokenHash(db: DB, tokenHash: string, clock: Clock): TokenCheck {
  const row = db.prepare('SELECT user_id, revoked_at, expires_at FROM api_tokens WHERE token_hash = ?').get(tokenHash) as
    | { user_id: string; revoked_at: number | null; expires_at: number | null }
    | undefined;
  if (!row) return { ok: false, reason: 'invalid' };
  if (row.revoked_at) return { ok: false, reason: 'revoked' };
  const now = clock();
  if (row.expires_at != null && row.expires_at <= now) return { ok: false, reason: 'expired' };
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?').run(now, tokenHash);
  return { ok: true, userId: row.user_id, tokenHash };
}

export function resolveToken(db: DB, token: string, clock: Clock): string | null {
  const r = checkToken(db, token, clock);
  return r.ok ? r.userId : null;
}

export function revokeToken(db: DB, token: string, now: number): boolean {
  return revokeTokenHash(db, sha256(token), now);
}

export function revokeTokenHash(db: DB, tokenHash: string, now: number): boolean {
  return db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(now, tokenHash).changes > 0;
}

/** The person's tokens (never the token values). */
export function listTokens(db: DB, userId: string, now: number, currentHash?: string) {
  const rows = db.prepare('SELECT * FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC').all(userId) as any[];
  return rows.map((r) => ({
    token_id: tokenIdOf(r.token_hash),
    label: r.label ?? null,
    created_at: iso(r.created_at),
    last_used_at: iso(r.last_used_at),
    expires_at: iso(r.expires_at),
    status: r.revoked_at ? 'revoked' : r.expires_at != null && r.expires_at <= now ? 'expired' : 'active',
    current: !!currentHash && r.token_hash === currentHash,
  }));
}

/** Revokes one token of this user by its public id, or all other active tokens with "all_except_current". */
export function revokeTokenById(db: DB, userId: string, tokenId: string, now: number, currentHash?: string) {
  if (tokenId === 'all_except_current') {
    const n = db
      .prepare('UPDATE api_tokens SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND token_hash <> ?')
      .run(now, userId, currentHash ?? '').changes;
    return { revoked: n };
  }
  const rows = db.prepare('SELECT token_hash FROM api_tokens WHERE user_id = ? AND revoked_at IS NULL').all(userId) as { token_hash: string }[];
  const hit = rows.find((r) => tokenIdOf(r.token_hash) === tokenId);
  if (!hit) throw new AppError('not_found', 'No active token with this token_id on your account (see list_tokens).');
  revokeTokenHash(db, hit.token_hash, now);
  return { revoked: 1, token_id: tokenId, was_current: hit.token_hash === currentHash };
}

export interface ExternalIdentity {
  provider: string;
  providerUserId: string;
  email?: string;
  emailVerified?: boolean;
  handle?: string;
}

/**
 * Finds or creates the user behind an identity. A verified email from any provider
 * links to the existing account with the same email.
 */
export function upsertUserForIdentity(db: DB, ident: ExternalIdentity, now: number): { userId: string; isNew: boolean } {
  return db.transaction(() => {
    const existing = db
      .prepare('SELECT i.user_id FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.provider_user_id = ? AND u.deleted_at IS NULL')
      .get(ident.provider, ident.providerUserId) as { user_id: string } | undefined;
    if (existing) return { userId: existing.user_id, isNew: false };
    // A login method of a deleted account starts a fresh account.
    db.prepare('DELETE FROM identities WHERE provider = ? AND provider_user_id = ?').run(ident.provider, ident.providerUserId);

    let userId: string | undefined;
    const email = ident.email?.toLowerCase();
    if (email && ident.emailVerified) {
      const byEmail = db.prepare('SELECT id FROM users WHERE email = ? AND deleted_at IS NULL').get(email) as { id: string } | undefined;
      userId = byEmail?.id;
    }
    const isNew = !userId;
    if (!userId) {
      userId = newId('usr');
      db.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)').run(userId, ident.emailVerified ? email ?? null : null, now);
    }
    db.prepare('INSERT INTO identities (provider, provider_user_id, user_id, handle, created_at) VALUES (?, ?, ?, ?, ?)').run(
      ident.provider,
      ident.providerUserId,
      userId,
      ident.handle ?? null,
      now,
    );
    return { userId, isNew };
  })();
}

/** Checks that a login may be linked to this account; throws identity_taken otherwise. Writes nothing. */
export function assertLinkable(db: DB, userId: string, ident: ExternalIdentity): { already: boolean } {
  const existing = db
    .prepare('SELECT i.user_id FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = ? AND i.provider_user_id = ? AND u.deleted_at IS NULL')
    .get(ident.provider, ident.providerUserId) as { user_id: string } | undefined;
  if (existing && existing.user_id === userId) return { already: true };
  if (existing) {
    throw new AppError('identity_taken', 'This login already belongs to another 0xLarp account. Log in with it and delete that account first, or keep them separate.');
  }
  // A verified email of the provider that belongs to ANOTHER account is the same person's other account:
  // never merge it into this one (protects against being handed a link to someone else's login).
  const mail = ident.email?.toLowerCase();
  if (mail && ident.emailVerified) {
    const other =
      db.prepare('SELECT id FROM users WHERE email = ? AND id <> ? AND deleted_at IS NULL').get(mail, userId) ??
      db.prepare(`SELECT i.user_id FROM identities i JOIN users u ON u.id = i.user_id WHERE i.provider = 'email' AND i.provider_user_id = ? AND i.user_id <> ? AND u.deleted_at IS NULL`).get(mail, userId);
    if (other) throw new AppError('identity_taken', 'The verified email of this login belongs to another 0xLarp account. It cannot be linked here.');
  }
  return { already: false };
}

/**
 * Explicitly links a login method to an existing account. Fails if this login, or its verified email,
 * already belongs to another account.
 */
export function linkIdentity(db: DB, userId: string, ident: ExternalIdentity, now: number): { linked: boolean; already: boolean } {
  return db.transaction(() => {
    if (assertLinkable(db, userId, ident).already) return { linked: true, already: true };
    db.prepare('DELETE FROM identities WHERE provider = ? AND provider_user_id = ?').run(ident.provider, ident.providerUserId);
    db.prepare('INSERT INTO identities (provider, provider_user_id, user_id, handle, created_at) VALUES (?, ?, ?, ?, ?)').run(
      ident.provider,
      ident.providerUserId,
      userId,
      ident.handle ?? null,
      now,
    );
    const email = ident.email?.toLowerCase();
    if (email && ident.emailVerified) db.prepare('UPDATE users SET email = COALESCE(email, ?) WHERE id = ?').run(email, userId);
    return { linked: true, already: false };
  })();
}

/** a***@e***.com: enough for the owner to recognise the account, not enough to learn it. */
export function maskEmail(email: string | null | undefined): string {
  if (!email) return '(no email)';
  const [local, domain = ''] = email.split('@');
  const dot = domain.lastIndexOf('.');
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  const tld = dot > 0 ? domain.slice(dot) : '';
  return `${local.slice(0, 1)}***@${host.slice(0, 1)}***${tld}`;
}

/** What the confirmation page shows about the account a login would be linked to. */
export function describeAccount(db: DB, userId: string): { masked_email: string; logins: string[] } {
  const u = db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as { email: string | null } | undefined;
  const rows = db.prepare('SELECT DISTINCT provider FROM identities WHERE user_id = ? ORDER BY provider').all(userId) as { provider: string }[];
  return { masked_email: maskEmail(u?.email), logins: rows.map((r) => r.provider) };
}

/** Removes one login method; the last one cannot be removed (the account would be unreachable). */
export function unlinkIdentity(db: DB, userId: string, provider: string, providerUserId?: string) {
  const rows = db.prepare('SELECT provider, provider_user_id FROM identities WHERE user_id = ?').all(userId) as { provider: string; provider_user_id: string }[];
  const target = rows.filter((r) => r.provider === provider && (!providerUserId || r.provider_user_id === providerUserId));
  if (target.length === 0) throw new AppError('not_found', `No ${provider} login on this account.`);
  if (target.length > 1) throw new AppError('ambiguous', `Several ${provider} logins: pass provider_user_id.`);
  if (rows.length <= 1) throw new AppError('last_login', 'This is the only login method of the account: link another one first.');
  db.prepare('DELETE FROM identities WHERE provider = ? AND provider_user_id = ? AND user_id = ?').run(provider, target[0].provider_user_id, userId);
  return { unlinked: provider, remaining: rows.length - 1 };
}

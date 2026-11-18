import crypto from 'node:crypto';
import type { DB } from '../db.js';
import { newId, sha256, type Clock } from '../util.js';

/** Issues an API token. Only its sha256 is stored; the plain value is returned once. */
export function issueToken(db: DB, userId: string, now: number): string {
  const token = `an_${crypto.randomBytes(32).toString('base64url')}`;
  db.prepare('INSERT INTO api_tokens (token_hash, user_id, created_at) VALUES (?, ?, ?)').run(sha256(token), userId, now);
  return token;
}

export function resolveToken(db: DB, token: string, clock: Clock): string | null {
  if (!token.startsWith('an_')) return null;
  const row = db
    .prepare('SELECT user_id FROM api_tokens WHERE token_hash = ? AND revoked_at IS NULL')
    .get(sha256(token)) as { user_id: string } | undefined;
  if (!row) return null;
  db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE token_hash = ?').run(clock(), sha256(token));
  return row.user_id;
}

export function revokeToken(db: DB, token: string, now: number): boolean {
  return db.prepare('UPDATE api_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL').run(now, sha256(token)).changes > 0;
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
      .prepare('SELECT user_id FROM identities WHERE provider = ? AND provider_user_id = ?')
      .get(ident.provider, ident.providerUserId) as { user_id: string } | undefined;
    if (existing) return { userId: existing.user_id, isNew: false };

    let userId: string | undefined;
    const email = ident.email?.toLowerCase();
    if (email && ident.emailVerified) {
      const byEmail = db.prepare('SELECT id FROM users WHERE email = ?').get(email) as { id: string } | undefined;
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

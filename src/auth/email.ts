import crypto from 'node:crypto';
import { z } from 'zod';
import type { DB } from '../db.js';
import { AppError } from '../errors.js';
import type { Mailer } from '../mailer.js';
import { HOUR, safeEqual, sha256 } from '../util.js';
import { DEFAULT_TOKEN_TTL_DAYS, issueToken, linkIdentity, upsertUserForIdentity } from './tokens.js';

const OTP_TTL_MS = 10 * 60_000;
const MAX_ATTEMPTS = 5;
const MAX_CODES_PER_HOUR = 5;

const emailSchema = z.string().trim().toLowerCase().pipe(z.email());

function hashCode(email: string, code: string): string {
  return sha256(`otp:${email}:${code}`);
}

export async function startEmailLogin(db: DB, mailer: Mailer, rawEmail: string, now: number) {
  const email = emailSchema.parse(rawEmail);
  const recent = db
    .prepare('SELECT COUNT(*) AS n FROM email_otps WHERE email = ? AND created_at > ?')
    .get(email, now - HOUR) as { n: number };
  if (recent.n >= MAX_CODES_PER_HOUR) throw new AppError('rate_limited', 'Too many codes for this email. Try again in an hour.');

  const code = crypto.randomInt(0, 1_000_000).toString().padStart(6, '0');
  db.prepare('INSERT INTO email_otps (email, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?)').run(
    email,
    hashCode(email, code),
    now,
    now + OTP_TTL_MS,
  );
  await mailer.send(
    email,
    'Your 0xLarp login code',
    `Your 0xLarp login code: ${code}\n\nGive it to your AI agent. It expires in 10 minutes. If you did not request it, ignore this email.`,
  );
  return { sent: true, email, expires_in_seconds: OTP_TTL_MS / 1000 };
}

/** Checks the code and consumes it. Returns the normalized email. */
function consumeCode(db: DB, rawEmail: string, rawCode: string, now: number): string {
  const email = emailSchema.parse(rawEmail);
  const code = rawCode.trim();
  const otp = db
    .prepare('SELECT * FROM email_otps WHERE email = ? AND used_at IS NULL ORDER BY id DESC LIMIT 1')
    .get(email) as { id: number; code_hash: string; attempts: number; expires_at: number } | undefined;
  if (!otp || otp.expires_at < now) throw new AppError('code_invalid', 'No valid code. Request a new one with auth_email_start.');
  if (otp.attempts >= MAX_ATTEMPTS) throw new AppError('code_locked', 'Too many wrong attempts. Request a new code.');
  if (!safeEqual(otp.code_hash, hashCode(email, code))) {
    db.prepare('UPDATE email_otps SET attempts = attempts + 1 WHERE id = ?').run(otp.id);
    throw new AppError('code_invalid', 'Wrong code.');
  }
  db.prepare('UPDATE email_otps SET used_at = ? WHERE id = ?').run(now, otp.id);
  return email;
}

export function verifyEmailLogin(db: DB, rawEmail: string, rawCode: string, now: number, ttlDays = DEFAULT_TOKEN_TTL_DAYS) {
  const email = consumeCode(db, rawEmail, rawCode, now);
  const { userId, isNew } = upsertUserForIdentity(db, { provider: 'email', providerUserId: email, email, emailVerified: true }, now);
  return { userId, isNew, token: issueToken(db, userId, now, ttlDays, 'email login') };
}

/** Same code flow, but attaches the email login to an account that is already logged in. */
export function verifyEmailLink(db: DB, userId: string, rawEmail: string, rawCode: string, now: number) {
  const email = consumeCode(db, rawEmail, rawCode, now);
  const r = linkIdentity(db, userId, { provider: 'email', providerUserId: email, email, emailVerified: true }, now);
  return { linked: 'email', email, already_linked: r.already };
}

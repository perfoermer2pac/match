import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { App } from '../app.js';
import { HOUR, sha256 } from '../util.js';

export const ADMIN_COOKIE = 'an_admin';
const SESSION_TTL_MS = 12 * HOUR;
const MAX_FAILURES = 10;
const FAILURE_WINDOW_MS = 15 * 60_000;

function cookieValue(req: Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return undefined;
}

/**
 * Admin auth: ADMIN_PASSWORD (login form -> httpOnly cookie session) and/or ADMIN_TOKEN
 * (same login form, or `Authorization: Bearer` for scripts). MCP api tokens are never accepted.
 */
export class AdminAuth {
  private failures = new Map<string, number[]>();

  constructor(private app: App) {}

  get enabled(): boolean {
    return !!(this.app.config.admin.password || this.app.config.admin.token);
  }

  /** Constant-time comparison against each configured secret. */
  checkSecret(input: string): boolean {
    const given = Buffer.from(sha256(`admin:${input}`), 'hex');
    let ok = false;
    for (const secret of [this.app.config.admin.password, this.app.config.admin.token]) {
      if (!secret) continue;
      const want = Buffer.from(sha256(`admin:${secret}`), 'hex');
      if (crypto.timingSafeEqual(given, want)) ok = true;
    }
    return ok;
  }

  tooManyFailures(ip: string): boolean {
    const now = Date.now();
    const list = (this.failures.get(ip) ?? []).filter((t) => now - t < FAILURE_WINDOW_MS);
    this.failures.set(ip, list);
    return list.length >= MAX_FAILURES;
  }

  /** Counts only, no addresses. In memory: reset on restart. */
  failureStats(): { ips_tracked: number; recent_failures: number } {
    const now = Date.now();
    let recent = 0;
    for (const list of this.failures.values()) recent += list.filter((t) => now - t < FAILURE_WINDOW_MS).length;
    return { ips_tracked: this.failures.size, recent_failures: recent };
  }

  noteFailure(ip: string): void {
    this.failures.set(ip, [...(this.failures.get(ip) ?? []), Date.now()]);
  }

  createSession(): { token: string; maxAgeSec: number } {
    const token = crypto.randomBytes(32).toString('base64url');
    const now = this.app.clock();
    this.app.db.prepare('DELETE FROM admin_sessions WHERE expires_at < ?').run(now);
    this.app.db.prepare('INSERT INTO admin_sessions (token_hash, created_at, expires_at) VALUES (?, ?, ?)').run(sha256(token), now, now + SESSION_TTL_MS);
    return { token, maxAgeSec: SESSION_TTL_MS / 1000 };
  }

  destroySession(req: Request): void {
    const t = cookieValue(req, ADMIN_COOKIE);
    if (t) this.app.db.prepare('DELETE FROM admin_sessions WHERE token_hash = ?').run(sha256(t));
  }

  cookie(token: string, maxAgeSec: number): string {
    const secure = this.app.config.publicBaseUrl.startsWith('https://') ? '; Secure' : '';
    return `${ADMIN_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${maxAgeSec}${secure}`;
  }

  isAdmin(req: Request): boolean {
    const bearer = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (bearer && this.app.config.admin.token) {
      const a = Buffer.from(sha256(`admin:${bearer}`), 'hex');
      const b = Buffer.from(sha256(`admin:${this.app.config.admin.token}`), 'hex');
      if (crypto.timingSafeEqual(a, b)) return true;
    }
    const t = cookieValue(req, ADMIN_COOKIE);
    if (!t) return false;
    const row = this.app.db.prepare('SELECT expires_at FROM admin_sessions WHERE token_hash = ?').get(sha256(t)) as { expires_at: number } | undefined;
    return !!row && row.expires_at > this.app.clock();
  }

  /** For /admin/api/*: 503 when disabled, 401 when not logged in. */
  requireApi = (req: Request, res: Response, next: NextFunction) => {
    if (!this.enabled) {
      res.status(503).json({ error: 'admin_disabled', message: 'Admin panel is disabled: set ADMIN_PASSWORD or ADMIN_TOKEN.' });
      return;
    }
    if (!this.isAdmin(req)) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  };

  /** For HTML pages: redirect to the login page. */
  requirePage = (req: Request, res: Response, next: NextFunction) => {
    if (!this.enabled || !this.isAdmin(req)) {
      res.redirect(302, '/admin/login');
      return;
    }
    next();
  };
}

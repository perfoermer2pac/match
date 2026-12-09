import express, { type Request, type Response, Router } from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { App } from '../app.js';
import { AppError } from '../errors.js';
import { AdminAuth } from './auth.js';
import { exportDataset } from './exports.js';
import { OpsQueries, type OpsContext } from './ops.js';
import { AdminQueries } from './queries.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'public');

function loginPage(message = '', disabled = false): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  const body = disabled
    ? `<p class="msg">The admin panel is disabled. Set <code>ADMIN_PASSWORD</code> or <code>ADMIN_TOKEN</code> in the server environment and restart.</p>`
    : `<form method="post" action="/admin/login">
         <label>Admin password or token<input type="password" name="password" autofocus autocomplete="current-password" required></label>
         <button type="submit">Sign in</button>
         ${message ? `<p class="err">${esc(message)}</p>` : ''}
       </form>`;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Agent Net admin: sign in</title>
<style>
body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f5f6f8;color:#1d2433;display:grid;place-items:center;min-height:100vh;margin:0}
.card{background:#fff;border:1px solid #e3e6eb;border-radius:12px;padding:32px;width:340px;box-shadow:0 1px 2px rgba(0,0,0,.04)}
h1{font-size:18px;margin:0 0 20px}label{display:block;font-size:13px;color:#5b6475}
input{display:block;width:100%;box-sizing:border-box;margin:6px 0 16px;padding:10px;border:1px solid #cfd4dc;border-radius:8px;font-size:14px}
button{width:100%;padding:10px;border:0;border-radius:8px;background:#3b5bdb;color:#fff;font-size:14px;cursor:pointer}
.err{color:#c92a2a;font-size:13px}.msg{font-size:14px;line-height:1.5}code{background:#f1f3f5;padding:1px 4px;border-radius:4px}
</style></head><body><div class="card"><h1>Agent Net admin</h1>${body}</div></body></html>`;
}

export function createAdminRouter(app: App, ctx: Omit<OpsContext, 'adminFailures'>): Router {
  const r = Router();
  const auth = new AdminAuth(app);
  const q = new AdminQueries(app);
  const ops = new OpsQueries(app, q, { ...ctx, adminFailures: () => auth.failureStats() });

  r.get('/login', (_req, res) => {
    res.status(auth.enabled ? 200 : 503).type('html').send(loginPage('', !auth.enabled));
  });

  r.post('/login', express.urlencoded({ extended: false }), (req: Request, res: Response) => {
    const wantsJson = !!req.is('application/json');
    if (!auth.enabled) {
      res.status(503).json({ error: 'admin_disabled' });
      return;
    }
    const ip = req.ip ?? 'unknown';
    if (auth.tooManyFailures(ip)) {
      res.status(429).type('html').send(loginPage('Too many attempts. Try again in 15 minutes.'));
      return;
    }
    const password = typeof req.body?.password === 'string' ? req.body.password : '';
    if (!password || !auth.checkSecret(password)) {
      auth.noteFailure(ip);
      if (wantsJson) res.status(401).json({ error: 'wrong_password' });
      else res.status(401).type('html').send(loginPage('Wrong password.'));
      return;
    }
    const s = auth.createSession();
    res.setHeader('Set-Cookie', auth.cookie(s.token, s.maxAgeSec));
    if (wantsJson) res.json({ ok: true });
    else res.redirect(303, '/admin/');
  });

  r.post('/logout', (req, res) => {
    auth.destroySession(req);
    res.setHeader('Set-Cookie', auth.cookie('', 0));
    res.redirect(303, '/admin/login');
  });

  // ---------- JSON API ----------
  const api = Router();
  api.use(auth.requireApi);
  // CSRF guard: state-changing calls must be JSON (cross-site forms cannot send it without CORS).
  api.use((req, res, next) => {
    if (req.method !== 'GET' && !req.is('application/json')) {
      res.status(415).json({ error: 'json_required' });
      return;
    }
    next();
  });
  const h = (fn: (req: Request) => unknown) => (req: Request, res: Response) => {
    try {
      res.json(fn(req));
    } catch (e) {
      if (e instanceof AppError) res.status(e.code === 'not_found' ? 404 : 400).json({ error: e.code, message: e.message });
      else {
        console.error('admin api error', e);
        res.status(500).json({ error: 'internal' });
      }
    }
  };
  const num = (v: unknown) => (v === undefined || v === '' ? undefined : Number(v));
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);

  const query = (req: Request): Record<string, string | undefined> => Object.fromEntries(Object.entries(req.query).map(([k, v]) => [k, typeof v === 'string' ? v : undefined]));

  api.get('/overview', h(() => {
    const hist = ops.scoreHistogram();
    return { ...q.overview(), funnel: ops.funnel(), score_histogram: hist.buckets, score_scale: hist.scale, alerts: ops.alerts() };
  }));
  api.get('/kpis', h(() => ops.kpis()));
  api.get('/status', h(() => ({ ...ops.status(), alerts: ops.alerts() })));
  api.get('/flags', h((req) => q.flaggedProfiles(num(req.query.limit))));
  api.get('/alerts', h(() => ({ alerts: ops.alerts() })));
  api.get('/timeseries', h((req) => q.timeseries(num(req.query.days) ?? 30)));
  api.get('/users', h((req) => q.users({ q: str(req.query.q), status: str(req.query.status), limit: num(req.query.limit), offset: num(req.query.offset), from: str(req.query.from), to: str(req.query.to), min_rep: num(req.query.min_rep), max_rep: num(req.query.max_rep), provider: str(req.query.provider) })));
  api.get('/users/:id', h((req) => ({ ...q.user(String(req.params.id)), tokens: ops.tokens({ user: String(req.params.id) }).tokens })));
  api.get('/matches', h((req) => q.matches({ status: str(req.query.status), min_score: num(req.query.min_score), max_score: num(req.query.max_score), user: str(req.query.user), limit: num(req.query.limit), from: str(req.query.from), to: str(req.query.to), round: str(req.query.round) })));
  api.get('/rounds', h((req) => q.rounds(num(req.query.limit) ?? 100, { errors_only: req.query.errors_only === '1' })));
  api.get('/reports', h((req) => q.reports(str(req.query.status) ?? 'open')));
  api.get('/llm', h((req) => q.llmCalls(num(req.query.limit) ?? 200, { status: str(req.query.status), kind: str(req.query.kind), model: str(req.query.model), from: str(req.query.from), to: str(req.query.to) })));
  api.get('/audit', h((req) => q.audit(num(req.query.limit) ?? 200, { action: str(req.query.action), target: str(req.query.target), from: str(req.query.from), to: str(req.query.to) })));
  api.get('/tokens', h((req) => ops.tokens({ user: str(req.query.user), state: str(req.query.state), limit: num(req.query.limit) })));
  api.get('/sessions', h(() => ops.sessions()));
  api.get('/metrics', (_req, res) => {
    res.type('text/plain; version=0.0.4').send(ops.metricsText());
  });
  api.get('/export/:dataset', (req, res) => {
    try {
      const dataset = String(req.params.dataset).replace(/\.csv$/, '');
      const { filename, csv } = exportDataset(dataset, q, ops, query(req));
      // Data leaves the panel: leave a trace in the audit log.
      q.audited('export', 'dataset', dataset, { filters: query(req), bytes: csv.length }, () => null);
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.type('text/csv; charset=utf-8').send(csv);
    } catch (e) {
      if (e instanceof AppError) res.status(e.code === 'not_found' ? 404 : 400).json({ error: e.code, message: e.message });
      else {
        console.error('admin export error', e);
        res.status(500).json({ error: 'internal' });
      }
    }
  });
  api.post('/users/:id/suspend', h((req) => q.suspend(String(req.params.id), req.body?.reason)));
  api.post('/users/:id/unsuspend', h((req) => q.unsuspend(String(req.params.id), req.body?.reason)));
  api.post('/users/:id/reputation', h((req) => q.setReputation(String(req.params.id), req.body?.value, req.body?.reason)));
  api.post('/users/:id/revoke-tokens', h((req) => ops.revokeUserTokens(String(req.params.id), req.body?.reason)));
  api.post('/tokens/:fingerprint/revoke', h((req) => ops.revokeTokenByFingerprint(String(req.params.fingerprint), req.body?.reason)));
  api.post('/reports/:id/dismiss', h((req) => q.dismissReport(String(req.params.id), req.body?.note)));
  r.use('/api', api);

  // ---------- SPA ----------
  r.get(['/', ''], auth.requirePage, (_req, res) => res.sendFile(path.join(PUBLIC_DIR, 'index.html')));
  r.use('/assets', auth.requirePage, express.static(PUBLIC_DIR, { index: false, maxAge: 0 }));

  return r;
}

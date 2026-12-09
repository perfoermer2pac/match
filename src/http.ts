import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import express, { type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { App } from './app.js';
import { checkToken } from './auth/tokens.js';
import { confirmPage, confirmResultPage, linkConfirmPage, linkErrorPage, linkResultPage } from './confirm-page.js';
import { createAdminRouter } from './admin/router.js';
import { createMcpServer, type SessionState } from './mcp/server.js';
import { readVersion } from './version.js';

function page(title: string, body: string): string {
  const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
  return `<!doctype html><meta charset="utf-8"><title>${esc(title)}</title>
<body style="font-family:system-ui;max-width:520px;margin:15vh auto;padding:0 16px"><h2>${esc(title)}</h2><p>${esc(body)}</p></body>`;
}

/** Streamable HTTP MCP endpoint at /mcp plus the OAuth callback page. */
export function createHttpApp(app: App) {
  const http = express();
  http.set('trust proxy', app.config.trustProxy);
  http.use(express.json({ limit: '256kb' }));
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const version = readVersion();
  const startedAt = Date.now();

  // Per-IP request limit on /mcp (in memory, per minute). Login starts also have per-IP daily limits.
  const ipWindow = new Map<string, { start: number; n: number }>();
  http.use('/mcp', (req, res, next) => {
    const limit = app.config.ipLimits.mcpPerMinute;
    if (!limit) return next();
    const ip = req.ip ?? 'unknown';
    const now = Date.now();
    const w = ipWindow.get(ip);
    if (!w || now - w.start >= 60_000) {
      ipWindow.set(ip, { start: now, n: 1 });
      if (ipWindow.size > 10_000) for (const [k, v] of ipWindow) if (now - v.start >= 60_000) ipWindow.delete(k);
      return next();
    }
    if (++w.n > limit) {
      res.status(429).json({ error: 'rate_limited', message: 'Too many requests from this address. Slow down.' });
      return;
    }
    next();
  });

  // Optional bearer token -> req.auth (the SDK passes it to tools as extra.authInfo).
  http.use('/mcp', (req: Request & { auth?: any }, res: Response, next) => {
    const h = req.headers.authorization;
    if (!h) return next();
    const token = h.replace(/^Bearer\s+/i, '').trim();
    const r = checkToken(app.db, token, app.clock);
    if (!r.ok) {
      const message =
        r.reason === 'expired'
          ? 'This api_token expired. Log in again (auth_methods) to get a new one.'
          : r.reason === 'revoked'
            ? 'This api_token was revoked. Log in again to get a new one.'
            : 'Unknown api_token.';
      res.status(401).json({ error: r.reason === 'invalid' ? 'invalid_token' : `token_${r.reason}`, message });
      return;
    }
    req.auth = { token, clientId: 'agent', scopes: [], extra: { userId: r.userId, tokenHash: r.tokenHash } };
    next();
  });

  http.post('/mcp', async (req, res) => {
    const sid = req.headers['mcp-session-id'] as string | undefined;
    let transport = sid ? sessions.get(sid) : undefined;
    if (!transport) {
      if (sid || !isInitializeRequest(req.body)) {
        res.status(400).json({ jsonrpc: '2.0', error: { code: -32000, message: 'Unknown or missing session. Send initialize first.' }, id: null });
        return;
      }
      const state: SessionState = { ip: req.ip };
      const t = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        onsessioninitialized: (id) => {
          sessions.set(id, t);
        },
      });
      t.onclose = () => {
        if (t.sessionId) sessions.delete(t.sessionId);
      };
      await createMcpServer(app, state).connect(t);
      transport = t;
    }
    await transport.handleRequest(req as any, res, req.body);
  });

  const sessionRequest = async (req: Request, res: Response) => {
    const sid = req.headers['mcp-session-id'] as string | undefined;
    const transport = sid ? sessions.get(sid) : undefined;
    if (!transport) {
      res.status(400).send('Unknown session');
      return;
    }
    await transport.handleRequest(req as any, res);
  };
  http.get('/mcp', sessionRequest);
  http.delete('/mcp', sessionRequest);

  const noStore = (res: Response) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  };
  http.get('/oauth/:provider/callback', async (req, res) => {
    noStore(res);
    const q = req.query as Record<string, string | undefined>;
    const r = await app.oauth.handleCallback(req.params.provider, { code: q.code, state: q.state, error: q.error }, app.clock());
    if (r.ok && 'confirm' in r && r.confirm) {
      res.type('html').send(linkConfirmPage(r.confirm.provider, r.confirm.confirm_token, r.confirm.provider_account, r.confirm.target));
      return;
    }
    res.status(r.ok ? 200 : 400).type('html').send(page(r.ok ? '0xLarp: signed in' : '0xLarp: login failed', r.message));
  });
  // Linking a login method to an existing account needs this explicit POST from the page that names the account.
  http.post('/oauth/:provider/confirm', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    noStore(res);
    const body = (req.body ?? {}) as Record<string, string>;
    const action = body.action;
    if (action !== 'link' && action !== 'cancel') {
      res.status(400).type('html').send(linkResultPage(false, 'Unknown action.'));
      return;
    }
    const r = app.oauth.confirmLink(req.params.provider, String(body.token ?? ''), action === 'link', app.clock());
    res.status(r.ok ? 200 : 400).type('html').send(linkResultPage(r.ok, r.message));
  });

  // One-time profile confirmation page (TZ 5.2, option 3): the human approves an exact snapshot
  // outside the agent's chat. GET only shows it; approving needs a POST from the page's button.
  const confirmHeaders = (res: Response) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'");
  };
  http.get('/confirm/:token', (req, res) => {
    confirmHeaders(res);
    const t = app.net.approvalLinkTarget(req.params.token);
    if (!t.ok) {
      res.status(410).type('html').send(linkErrorPage(t.reason));
      return;
    }
    res.type('html').send(confirmPage(t.version, t.pendingNote, t.preview));
  });
  http.post('/confirm/:token', express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    confirmHeaders(res);
    const t = app.net.approvalLinkTarget(req.params.token);
    if (!t.ok) {
      res.status(410).type('html').send(linkErrorPage(t.reason));
      return;
    }
    const action = (req.body as Record<string, string> | undefined)?.action;
    if (action !== 'approve' && action !== 'reject') {
      res.status(400).type('html').send(linkErrorPage('bad_request'));
      return;
    }
    try {
      app.net.assertActive(t.userId);
      const noteId = String((req.body as Record<string, string>).note_id ?? '');
      app.net.decideProfile(t.userId, t.version, action === 'approve', 'link', { noteId });
      res.type('html').send(confirmResultPage(action === 'approve', t.version));
    } catch (e) {
      res.status(409).type('html').send(linkErrorPage((e as { code?: string }).code === 'note_changed' ? 'note_changed' : 'not_draft'));
    }
  });

  http.use('/admin', (_req, res, next) => {
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Cache-Control', 'no-store');
    next();
  }, createAdminRouter(app, { startedAt, mcpSessions: () => sessions.size, version }));

  // Public liveness/readiness: no secrets, no counts of people. 503 when the database does not answer.
  http.get('/health', (_req, res) => {
    let dbOk = true;
    try {
      app.db.prepare('SELECT 1').get();
    } catch {
      dbOk = false;
    }
    res.status(dbOk ? 200 : 503).json({
      ok: dbOk,
      db: dbOk,
      version: version.version,
      release: version.release,
      uptime_s: Math.round((Date.now() - startedAt) / 1000),
      llm: app.llm.name,
      mock_llm: app.llm.isMock,
      login_methods: ['email', ...app.oauth.enabledProviders()],
      profile_approval: app.config.profileApproval,
    });
  });

  http.get('/', (_req, res) => {
    res.type('html').send(page('0xLarp', 'MCP server for AI agents. Connect your agent to /mcp (Streamable HTTP).'));
  });

  return { http, sessions };
}

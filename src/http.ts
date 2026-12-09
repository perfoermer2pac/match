import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import express, { type Request, type Response } from 'express';
import { randomUUID } from 'node:crypto';
import type { App } from './app.js';
import { resolveToken } from './auth/tokens.js';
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
  http.set('trust proxy', 'loopback');
  http.use(express.json({ limit: '256kb' }));
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const version = readVersion();
  const startedAt = Date.now();

  // Optional bearer token -> req.auth (the SDK passes it to tools as extra.authInfo).
  http.use('/mcp', (req: Request & { auth?: any }, res: Response, next) => {
    const h = req.headers.authorization;
    if (!h) return next();
    const token = h.replace(/^Bearer\s+/i, '').trim();
    const userId = resolveToken(app.db, token, app.clock);
    if (!userId) {
      res.status(401).json({ error: 'invalid_token' });
      return;
    }
    req.auth = { token, clientId: 'agent', scopes: [], extra: { userId } };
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
      const state: SessionState = {};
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

  http.get('/oauth/:provider/callback', async (req, res) => {
    const q = req.query as Record<string, string | undefined>;
    const r = await app.oauth.handleCallback(req.params.provider, { code: q.code, state: q.state, error: q.error }, app.clock());
    res.status(r.ok ? 200 : 400).type('html').send(page(r.ok ? 'Agent Net: signed in' : 'Agent Net: login failed', r.message));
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
    });
  });

  http.get('/', (_req, res) => {
    res.type('html').send(page('Agent Net', 'MCP server for AI agents. Connect your agent to /mcp (Streamable HTTP).'));
  });

  return { http, sessions };
}

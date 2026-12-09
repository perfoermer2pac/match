import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Starts the REAL entry point (`node --import tsx src/main.ts`) exactly like the systemd unit does:
 * environment only, file database, DEV console mailer (the login code is read from the server log),
 * then SIGTERM and a second start on the same database.
 */

const ROOT = path.resolve(import.meta.dirname, '..');
let dir: string;
let port: number;
const children: ChildProcess[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(p));
    });
    s.on('error', reject);
  });
}

function start(extraEnv: Record<string, string> = {}) {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: dir,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    PUBLIC_BASE_URL: `http://127.0.0.1:${port}`,
    DATABASE_PATH: path.join(dir, 'data', 'larp.db'),
    LLM_PROVIDER: 'mock',
    OPENROUTER_API_KEY: '',
    ADMIN_TOKEN: 'process-test-admin-token-789',
    ...extraEnv,
  };
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { cwd: ROOT, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  let log = '';
  child.stdout!.on('data', (d) => (log += d));
  child.stderr!.on('data', (d) => (log += d));
  const exited = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
  return { child, exited, log: () => log };
}

async function waitHealthy(timeoutMs = 20000): Promise<any> {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return r.json();
    } catch {
      /* not yet */
    }
    if (Date.now() - t0 > timeoutMs) throw new Error('server did not become healthy');
    await new Promise((r) => setTimeout(r, 100));
  }
}

async function connect(token?: string) {
  const c = new Client({ name: 'process-test', version: '1.0.0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), { requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined }));
  return c;
}
async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r: any = await c.callTool({ name, arguments: args });
  const parsed = JSON.parse(r.content[0].text);
  if (r.isError) throw Object.assign(new Error(parsed.message), { code: parsed.error });
  return parsed;
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larp-proc-'));
  port = await freePort();
});
afterAll(() => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('real process: start, serve, stop, start again', () => {
  it('logs in through the dev mailer, stops cleanly on SIGTERM and keeps data after restart', async () => {
    const first = start();
    const health = await waitHealthy();
    expect(health).toMatchObject({ ok: true, db: true, mock_llm: true, login_methods: ['email'] });
    expect(first.log()).toContain('Mailer: DEV console');

    const c = await connect();
    const email = 'proc@example.com';
    await call(c, 'auth_email_start', { email });
    const code = /\[DEV MAILER - NOT SENT\] to=proc@example\.com[\s\S]*?\b(\d{6})\b/.exec(first.log())?.[1];
    expect(code).toBeTruthy();
    const auth = await call(c, 'auth_email_verify', { email, code });
    const draft = await call(c, 'propose_profile', { name: 'Proc', role: 'Tester', offers: ['testing'], seeks: ['reviews'], topics: [], language: 'en', timezone: 'UTC', social_links: [], exclusions: [] });
    await call(c, 'approve_profile', { version: draft.version, approve: true });
    expect((await call(c, 'whoami')).user_id).toBe(auth.user_id);
    expect(first.log()).not.toContain(auth.api_token); // the token is never logged
    await c.close();

    // admin pages work in production mode
    const st = await (await fetch(`http://127.0.0.1:${port}/admin/api/status`, { headers: { Authorization: 'Bearer process-test-admin-token-789' } })).json(); // check-repo:ignore
    expect(st.db.schema_version).toBeGreaterThanOrEqual(3);
    expect(st.env).toBe('production');
    expect(st.db.path).toBe(path.join(dir, 'data', 'larp.db'));

    first.child.kill('SIGTERM');
    expect(await first.exited).toBe(0);

    const second = start();
    await waitHealthy();
    const c2 = await connect(auth.api_token);
    expect((await call(c2, 'get_profile')).profile.name).toBe('Proc');
    await c2.close();
    second.child.kill('SIGTERM');
    expect(await second.exited).toBe(0);
  }, 60000);

  it('refuses to start when MAILER=resend has no key (fails fast, no half-working service)', async () => {
    const bad = start({ MAILER: 'resend', RESEND_API_KEY: '', PORT: String(await freePort()) });
    const code = await bad.exited;
    expect(code).not.toBe(0);
    expect(bad.log()).toMatch(/RESEND_API_KEY/);
  }, 30000);
});

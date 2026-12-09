import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHttpApp } from '../src/http.js';
import type { TestApp } from './helpers.js';

/** Real HTTP server + real MCP clients for a TestApp. Call close() in afterAll/afterEach. */
export async function serveMcp(app: TestApp) {
  const { http } = createHttpApp(app);
  const server: Server = await new Promise((resolve) => {
    const s = http.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const clients: Client[] = [];
  const connect = async (token?: string) => {
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: token ? { headers: { Authorization: `Bearer ${token}` } } : undefined,
    });
    await client.connect(transport);
    clients.push(client);
    return client;
  };
  const close = async () => {
    for (const c of clients) await c.close().catch(() => {});
    await new Promise((r) => server.close(r));
  };
  return { base, connect, close };
}

export async function call(c: Client, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r: any = await c.callTool({ name, arguments: args });
  const text = r.content[0].text as string;
  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error(text), { code: 'sdk_error' });
  }
  if (r.isError) throw Object.assign(new Error(parsed.message), { code: parsed.error });
  return parsed;
}

/** Email login over MCP; returns the logged-in client and its token. */
export async function mcpLogin(app: TestApp, connect: (t?: string) => Promise<Client>, email: string) {
  const c = await connect();
  await call(c, 'auth_email_start', { email });
  const auth = await call(c, 'auth_email_verify', { email, code: app.mail.lastCodeFor(email)! });
  return { c, token: auth.api_token as string, userId: auth.user_id as string, auth };
}

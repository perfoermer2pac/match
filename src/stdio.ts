import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from './app.js';
import { resolveToken } from './auth/tokens.js';
import { ConsoleDevMailer } from './mailer.js';
import { createMcpServer, type SessionState } from './mcp/server.js';

// stdout is the MCP channel: send all logs to stderr.
console.log = (...a: unknown[]) => console.error(...a);

const app = createApp();
if (app.mailer instanceof ConsoleDevMailer) console.error('[agent-net] DEV mailer: login codes go to stderr');
const state: SessionState = {};
const token = process.env.AGENT_NET_TOKEN;
if (token) {
  const userId = resolveToken(app.db, token, app.clock);
  if (!userId) console.error('[agent-net] AGENT_NET_TOKEN is invalid, continuing logged out');
  else state.userId = userId;
}
await createMcpServer(app, state).connect(new StdioServerTransport());

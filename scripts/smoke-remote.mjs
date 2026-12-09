#!/usr/bin/env node
// Post-deploy smoke check against a running server. Read-only: it creates no users and sends no emails.
//   node scripts/smoke-remote.mjs https://mcp.0xlarp.com [--expect-real-ai] [--expect-login email,github] [--expect-release <id>]
// With ADMIN_TOKEN in the environment it also reads /admin/api/status and prints its warnings.
// For a test server with a self-signed certificate set NODE_TLS_REJECT_UNAUTHORIZED=0 (never in production).
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

const args = process.argv.slice(2);
const base = (args.find((a) => /^https?:\/\//.test(a)) ?? '').replace(/\/$/, '');
if (!base) {
  console.error('Usage: smoke-remote.mjs <base-url> [--expect-real-ai] [--expect-login a,b] [--expect-release id]');
  process.exit(2);
}
const flag = (n) => args.includes(`--${n}`);
const opt = (n) => (args.includes(`--${n}`) ? args[args.indexOf(`--${n}`) + 1] : undefined);

let failed = 0;
const pass = (m) => console.log(`  ok   ${m}`);
const fail = (m) => {
  failed++;
  console.log(`  FAIL ${m}`);
};
const check = (cond, m) => (cond ? pass(m) : fail(m));
const REQUIRED_TOOLS = ['get_started', 'auth_methods', 'auth_email_start', 'auth_email_verify', 'auth_oauth_providers', 'propose_profile', 'approve_profile', 'list_tokens', 'revoke_token', 'get_candidates', 'evaluate', 'get_intros', 'confirm_intro', 'get_contacts', 'feedback', 'block', 'report'];

console.log(`smoke: ${base}`);

// 1. health
let health;
try {
  const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(10000) });
  health = await r.json();
  check(r.status === 200 && health.ok === true && health.db === true, `/health ok (db ${health.db}, version ${health.version}, release ${health.release ?? 'n/a'}, up ${health.uptime_s}s)`);
} catch (e) {
  fail(`/health unreachable: ${e.message}`);
}
if (health) {
  if (flag('expect-real-ai')) check(health.mock_llm === false, `real AI is on (${health.llm})`);
  else console.log(`  info AI: ${health.llm}${health.mock_llm ? ' (MOCK)' : ''}`);
  const want = opt('expect-login');
  if (want) for (const m of want.split(',')) check(health.login_methods.includes(m), `login method "${m}" is enabled`);
  else console.log(`  info login methods: ${health.login_methods.join(', ')}`);
  const rel = opt('expect-release');
  if (rel) check(health.release === rel, `release is ${rel}`);
}
if (base.startsWith('https://')) {
  const r = await fetch(`${base}/health`).catch(() => null);
  check(!!r?.headers.get('strict-transport-security'), 'HSTS header present');
  const http = await fetch(base.replace('https://', 'http://') + '/health', { redirect: 'manual' }).catch(() => null);
  check(http?.status === 301 || http?.status === 308, `http redirects to https (${http?.status ?? 'no answer'})`);
}

// 2. MCP over Streamable HTTP
try {
  const client = new Client({ name: 'smoke', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  check(REQUIRED_TOOLS.every((t) => names.includes(t)), `MCP initialize + ${names.length} tools listed`);
  const providers = JSON.parse((await client.callTool({ name: 'auth_oauth_providers', arguments: {} })).content[0].text);
  // Follow what the server reports in /health: email login can be disabled (AUTH_EMAIL_ENABLED=false).
  const reported = Array.isArray(health?.login_methods) ? health.login_methods : null;
  const listed = Array.isArray(providers.methods) ? providers.methods : [];
  const same = reported ? listed.length === reported.length && reported.every((m) => listed.includes(m)) : listed.length > 0;
  check(same, `auth_oauth_providers: ${listed.join(', ') || 'none'}${reported ? ` (matches /health: ${reported.join(', ') || 'none'})` : ''}`);
  const guarded = await client.callTool({ name: 'get_candidates', arguments: {} });
  check(guarded.isError && JSON.parse(guarded.content[0].text).error === 'unauthorized', 'protected tool refuses a caller without login');
  await client.close();
} catch (e) {
  fail(`MCP: ${e.message}`);
}

// 3. access control
const bad = await fetch(`${base}/mcp`, { method: 'POST', headers: { Authorization: 'Bearer an_invalid', 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' }).catch(() => null);
check(bad?.status === 401, `invalid bearer token is rejected (${bad?.status})`);
const adm = await fetch(`${base}/admin/api/overview`).catch(() => null);
check(adm?.status === 401 || adm?.status === 503, `admin API refuses anonymous callers (${adm?.status})`);
const admPage = await fetch(`${base}/admin/`, { redirect: 'manual' }).catch(() => null);
check(admPage?.status === 302, `admin page redirects anonymous callers to login (${admPage?.status})`);

// 4. optional admin status
if (process.env.ADMIN_TOKEN) {
  const r = await fetch(`${base}/admin/api/status`, { headers: { Authorization: `Bearer ${process.env.ADMIN_TOKEN}` } }).catch(() => null);
  if (r?.status === 200) {
    const s = await r.json();
    check(s.ok && s.db.quick_check === 'ok', `admin status: db ${s.db.quick_check}, schema v${s.db.schema_version}, ${s.sessions.mcp_live} live MCP sessions`);
    for (const w of s.warnings) console.log(`  warn ${w}`);
    for (const a of s.alerts) console.log(`  alert [${a.level}] ${a.message}`);
  } else fail(`admin status with ADMIN_TOKEN: HTTP ${r?.status}`);
}

console.log(failed ? `\nsmoke FAILED: ${failed} check(s)` : '\nsmoke passed');
process.exit(failed ? 1 : 0);

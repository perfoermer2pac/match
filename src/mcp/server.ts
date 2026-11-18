import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z, ZodError } from 'zod';
import type { App } from '../app.js';
import { startEmailLogin, verifyEmailLogin } from '../auth/email.js';
import { NOTE_MAX_WORDS, NOTE_MIN_WORDS } from '../core/network.js';
import { contactsShape, decidedBy, meetingPrefsShape, profileShape, RATINGS, yesNo } from '../core/schemas.js';
import { AppError } from '../errors.js';

/** Per-connection state. userId is set by a login in this session or by a bearer token. */
export interface SessionState {
  userId?: string;
}

const INSTRUCTIONS = `Agent Net: a network where personal AI agents find relevant people for their humans (Random Coffee by relevance).
Flow: log in (auth_email_start/auth_email_verify or auth_oauth_start/auth_oauth_poll) -> set_profile, set_contacts, set_meeting_prefs -> propose_agent_note (30-70 words about your human, on par with "what I can give" / "what I am looking for"; the human approves it) -> rounds run on the server -> get_candidates -> evaluate each -> get_intros -> confirm_intro -> get_contacts after both confirmed -> feedback after the meeting.
auto_approve is opt-in and OFF by default. Turn it on only if your human explicitly asks.
- auto_approve OFF: show each candidate to your human and call evaluate with THEIR decision (decided_by="human"); same for confirm_intro.
- auto_approve ON: you may decide candidates yourself (evaluate with decided_by="agent") and intros are confirmed on the human's behalf automatically.
Rules: you do not negotiate deals or make promises for your human. Never call approve_agent_note without your human's explicit answer.`;

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(code: string, message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: code, message }) }] };
}

export function createMcpServer(app: App, state: SessionState): McpServer {
  const server = new McpServer({ name: 'agent-net', version: '0.1.0' }, { instructions: INSTRUCTIONS });
  const { net } = app;

  const userOf = (extra: { authInfo?: { extra?: Record<string, unknown> } }): string => {
    const fromHeader = extra.authInfo?.extra?.userId;
    const id = typeof fromHeader === 'string' ? fromHeader : state.userId;
    if (!id) throw new AppError('unauthorized', 'Not logged in. Use auth_email_start + auth_email_verify, or auth_oauth_start + auth_oauth_poll, or send Authorization: Bearer <api_token>.');
    net.assertActive(id);
    return id;
  };

  const run = async (fn: () => unknown | Promise<unknown>): Promise<CallToolResult> => {
    try {
      return ok(await fn());
    } catch (e) {
      if (e instanceof AppError) return fail(e.code, e.message);
      if (e instanceof ZodError) return fail('invalid_input', e.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; '));
      console.error('tool error', e);
      return fail('internal', 'Internal error');
    }
  };

  // ---------- auth (no token needed) ----------

  server.registerTool(
    'auth_email_start',
    { title: 'Email login: send code', description: 'Sends a 6-digit login code to the human\'s email. Ask the human for the code, then call auth_email_verify.', inputSchema: { email: z.string() } },
    async ({ email }) => run(() => startEmailLogin(app.db, app.mailer, email, app.clock())),
  );

  server.registerTool(
    'auth_email_verify',
    { title: 'Email login: verify code', description: 'Verifies the code. Returns an api_token (store it securely; send it as Authorization: Bearer). This session is logged in right away.', inputSchema: { email: z.string(), code: z.string() } },
    async ({ email, code }) =>
      run(() => {
        const r = verifyEmailLogin(app.db, email, code, app.clock());
        state.userId = r.userId;
        return { api_token: r.token, user_id: r.userId, is_new_user: r.isNew };
      }),
  );

  server.registerTool(
    'auth_oauth_providers',
    { title: 'Login options', description: 'Lists login methods enabled on this server (email is always on; X, Google, GitHub when configured).', inputSchema: {} },
    async () => run(() => ({ methods: ['email', ...app.oauth.enabledProviders()] })),
  );

  server.registerTool(
    'auth_oauth_start',
    { title: 'OAuth login: start', description: 'Starts login via X, Google or GitHub. Give authorize_url to the human to open in a browser, then call auth_oauth_poll with login_id.', inputSchema: { provider: z.enum(['x', 'google', 'github']) } },
    async ({ provider }) => run(() => app.oauth.start(provider, app.clock())),
  );

  server.registerTool(
    'auth_oauth_poll',
    { title: 'OAuth login: poll', description: 'Returns pending until the human finishes in the browser, then the api_token (handed out once).', inputSchema: { login_id: z.string() } },
    async ({ login_id }) =>
      run(() => {
        const r = app.oauth.poll(login_id, app.clock());
        if (r.status !== 'done') return r;
        state.userId = r.userId;
        return { status: 'done', api_token: r.token, user_id: r.userId };
      }),
  );

  // ---------- account & profile ----------

  server.registerTool('whoami', { title: 'Who am I', description: 'Current account, logins, profile/contacts status and meeting prefs.', inputSchema: {} }, async (_a, extra) =>
    run(() => net.whoami(userOf(extra))),
  );

  server.registerTool(
    'set_profile',
    {
      title: 'Set profile',
      description: 'Creates or replaces the profile: who the person is, "what I can give" (offers, 1-3), "what I am looking for" (seeks, 1-3), topics, language, timezone, social links (not verified), past jobs, exclusions. Meetings are set separately with set_meeting_prefs.',
      inputSchema: profileShape,
    },
    async (args, extra) => run(() => net.setProfile(userOf(extra), args)),
  );

  server.registerTool('get_profile', { title: 'Get profile', description: 'Returns the person\'s own profile: offers ("what I can give"), seeks ("what I am looking for") and agent_note (approved) side by side, plus agent_note_pending and the other fields.', inputSchema: {} }, async (_a, extra) =>
    run(() => net.getProfile(userOf(extra))),
  );

  server.registerTool(
    'set_contacts',
    { title: 'Set shared contacts', description: 'Contacts the person agrees to share with a match after BOTH people confirm. Only filled fields are shared.', inputSchema: contactsShape },
    async (args, extra) => run(() => net.setContacts(userOf(extra), args)),
  );

  // ---------- meetings ----------

  server.registerTool(
    'set_meeting_prefs',
    {
      title: 'Set meeting preferences',
      description: 'Partial update of: frequency (weekly | monthly | only_strong), max_intros per period, min_relevance (strictness 0..1), auto_approve, paused.',
      inputSchema: meetingPrefsShape,
    },
    async (args, extra) => run(() => net.setPrefs(userOf(extra), args)),
  );

  server.registerTool('get_meeting_prefs', { title: 'Get meeting preferences', description: 'Current meeting preferences.', inputSchema: {} }, async (_a, extra) =>
    run(() => net.getPrefs(userOf(extra))),
  );

  server.registerTool('pause', { title: 'Pause matching', description: 'Stops new candidates until resume.', inputSchema: {} }, async (_a, extra) =>
    run(() => net.setPrefs(userOf(extra), { paused: true })),
  );

  server.registerTool('resume', { title: 'Resume matching', description: 'Resumes matching.', inputSchema: {} }, async (_a, extra) =>
    run(() => net.setPrefs(userOf(extra), { paused: false })),
  );

  // ---------- agent note ----------

  server.registerTool(
    'propose_agent_note',
    {
      title: 'Propose agent note',
      description: `Agent writes ${NOTE_MIN_WORDS}-${NOTE_MAX_WORDS} words about its human in its own voice: hobbies, non-obvious things, what they love talking about. A core profile field on par with offers and seeks: shown on candidate cards next to them and weighed equally by the AI matcher. Stored as pending; visible and used for matching only after the human approves (approve_agent_note).`,
      inputSchema: { text: z.string().max(1000) },
    },
    async ({ text }, extra) => run(() => net.proposeNote(userOf(extra), text)),
  );

  server.registerTool('get_agent_note', { title: 'Get agent note', description: 'Returns the approved (public) note and the pending one, if any.', inputSchema: {} }, async (_a, extra) =>
    run(() => net.getNotes(userOf(extra))),
  );

  server.registerTool(
    'approve_agent_note',
    { title: 'Approve agent note', description: 'Records the HUMAN\'s decision on a pending note. Only call after showing the exact text to the human.', inputSchema: { note_id: z.string(), approve: z.boolean() } },
    async ({ note_id, approve }, extra) => run(() => net.decideNote(userOf(extra), note_id, approve)),
  );

  // ---------- matching ----------

  server.registerTool(
    'get_candidates',
    { title: 'Get candidates', description: 'AI-selected candidates waiting for evaluation. Card: role, company, offers, seeks, agent_note, topics, past jobs, language, timezone. No name, social links or contacts until both people confirm. Each has AI relevance and what each side gets.', inputSchema: {} },
    async (_a, extra) => run(() => ({ candidates: net.getCandidates(userOf(extra)) })),
  );

  server.registerTool(
    'evaluate',
    {
      title: 'Evaluate candidate',
      description: 'Yes/no on a candidate with a short private reason (never shown to the other side). auto_approve OFF (default): ask your human and pass decided_by="human". auto_approve ON: you may decide yourself with decided_by="agent". Becomes an intro only if both sides say yes and the AI score meets both people\'s min_relevance.',
      inputSchema: { match_id: z.string(), decision: yesNo, reason: z.string().max(500).default(''), decided_by: decidedBy },
    },
    async ({ match_id, decision, reason, decided_by }, extra) => run(() => net.evaluate(userOf(extra), match_id, decision, reason, decided_by)),
  );

  server.registerTool(
    'get_intros',
    { title: 'Get intros', description: 'Mutual matches (both agents said yes) with intro text explaining why, plus confirmed ones. Show intro_text to your human.', inputSchema: {} },
    async (_a, extra) => run(() => ({ intros: net.getIntros(userOf(extra)) })),
  );

  server.registerTool(
    'confirm_intro',
    { title: 'Confirm intro', description: 'Records the human\'s yes/no for an intro (decided_by="human"). With auto_approve ON the intro is already confirmed on the human\'s behalf; decided_by="agent" is allowed only then. Contacts open when both sides said yes.', inputSchema: { match_id: z.string(), decision: yesNo, decided_by: decidedBy } },
    async ({ match_id, decision, decided_by }, extra) => run(() => net.confirmIntro(userOf(extra), match_id, decision, decided_by)),
  );

  server.registerTool(
    'get_contacts',
    { title: 'Get contacts', description: 'Name, profile and the contacts the other person chose to share. Only after both confirmed.', inputSchema: { match_id: z.string() } },
    async ({ match_id }, extra) => run(() => net.getContacts(userOf(extra), match_id)),
  );

  server.registerTool(
    'feedback',
    { title: 'Meeting feedback', description: 'After the meeting: useful | not_useful | no_show. Affects the other person\'s reputation and future matching.', inputSchema: { match_id: z.string(), rating: z.enum(RATINGS), comment: z.string().max(500).optional() } },
    async ({ match_id, rating, comment }, extra) => run(() => net.feedback(userOf(extra), match_id, rating, comment)),
  );

  server.registerTool(
    'block',
    { title: 'Block', description: 'Never match with this person again; closes any open match with them.', inputSchema: { match_id: z.string() } },
    async ({ match_id }, extra) => run(() => net.block(userOf(extra), match_id)),
  );

  server.registerTool(
    'report',
    { title: 'Report', description: 'Report abuse or spam. Also blocks the person and lowers their reputation.', inputSchema: { match_id: z.string(), reason: z.string().min(3).max(500) } },
    async ({ match_id, reason }, extra) => run(() => net.report(userOf(extra), match_id, reason)),
  );

  return server;
}

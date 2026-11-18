import path from 'node:path';

export type OAuthProviderId = 'github' | 'google' | 'x';

export interface OAuthClientConfig {
  clientId: string;
  clientSecret: string;
}

export interface Config {
  port: number;
  host: string;
  publicBaseUrl: string;
  databasePath: string;
  mailer: { kind: 'console' | 'resend'; resendApiKey?: string; from: string };
  llm: {
    provider: 'mock' | 'openai';
    apiKey?: string;
    baseUrl: string;
    model: string;
  };
  oauth: Partial<Record<OAuthProviderId, OAuthClientConfig>>;
  roundIntervalMinutes: number;
  admin: { password?: string; token?: string };
  rateLimits: Record<string, number>;
  matching: {
    shortlistSize: number;
    poolCap: number;
    strongThreshold: number;
    minReputation: number;
    expiryHours: number;
    rematchAfterDays: number;
  };
}

/** Second chance: a pair that met or was declined can be matched again after this many days. */
export const REMATCH_AFTER_DAYS = 14;

/** Default AI model for matching (OpenRouter id). */
export const DEFAULT_OPENROUTER_MODEL = 'z-ai/glm-5.3';

export const DEFAULT_RATE_LIMITS: Record<string, number> = {
  get_candidates: 200,
  evaluate: 100,
  confirm_intro: 100,
  propose_agent_note: 20,
  feedback: 50,
  block: 30,
  report: 5,
};

function num(v: string | undefined, d: number): number {
  if (v === undefined || v === '') return d;
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
}

function oauthFromEnv(env: NodeJS.ProcessEnv, prefix: string): OAuthClientConfig | undefined {
  const clientId = env[`${prefix}_CLIENT_ID`];
  const clientSecret = env[`${prefix}_CLIENT_SECRET`];
  if (clientId && clientSecret) return { clientId, clientSecret };
  return undefined;
}

/** Builds config from env. Secrets are only read here and never logged. */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const apiKey = env.LLM_API_KEY || env.OPENROUTER_API_KEY || env.OPENAI_API_KEY || undefined;
  // OpenRouter is the default; plain OpenAI only when OPENAI_API_KEY is the only key given.
  const usingOpenRouter = !(env.OPENAI_API_KEY && !env.OPENROUTER_API_KEY && !env.LLM_API_KEY);
  const providerEnv = (env.LLM_PROVIDER || 'auto').toLowerCase();
  const provider: 'mock' | 'openai' =
    providerEnv === 'mock' ? 'mock' : providerEnv === 'openai' ? 'openai' : apiKey ? 'openai' : 'mock';

  const rateLimits = { ...DEFAULT_RATE_LIMITS };
  for (const key of Object.keys(rateLimits)) {
    rateLimits[key] = num(env[`RATE_LIMIT_${key.toUpperCase()}`], rateLimits[key]);
  }

  const port = num(env.PORT, 8787);
  return {
    port,
    host: env.HOST || '127.0.0.1',
    publicBaseUrl: (env.PUBLIC_BASE_URL || `http://localhost:${port}`).replace(/\/$/, ''),
    databasePath: env.DATABASE_PATH || path.resolve('data/agent-net.db'),
    mailer: {
      kind: env.MAILER === 'resend' ? 'resend' : 'console',
      resendApiKey: env.RESEND_API_KEY,
      from: env.MAIL_FROM || 'Agent Net <login@example.com>',
    },
    llm: {
      provider,
      apiKey,
      baseUrl: (
        env.LLM_BASE_URL ||
        env.OPENAI_BASE_URL ||
        (usingOpenRouter ? 'https://openrouter.ai/api/v1' : 'https://api.openai.com/v1')
      ).replace(/\/$/, ''),
      model: env.LLM_MODEL || (usingOpenRouter ? DEFAULT_OPENROUTER_MODEL : 'gpt-4.1-mini'),
    },
    oauth: {
      github: oauthFromEnv(env, 'GITHUB'),
      google: oauthFromEnv(env, 'GOOGLE'),
      x: oauthFromEnv(env, 'X'),
    },
    roundIntervalMinutes: num(env.ROUND_INTERVAL_MINUTES, 0),
    admin: { password: env.ADMIN_PASSWORD || undefined, token: env.ADMIN_TOKEN || undefined },
    rateLimits,
    matching: {
      shortlistSize: num(env.MATCH_SHORTLIST_SIZE, 5),
      poolCap: num(env.MATCH_POOL_CAP, 40),
      strongThreshold: num(env.MATCH_STRONG_THRESHOLD, 0.85),
      minReputation: num(env.MATCH_MIN_REPUTATION, 0.4),
      expiryHours: num(env.INTRO_EXPIRY_HOURS, 72),
      rematchAfterDays: num(env.REMATCH_AFTER_DAYS, REMATCH_AFTER_DAYS),
    },
  };
}

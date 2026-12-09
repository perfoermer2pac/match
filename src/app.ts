import { OAuthService } from './auth/oauth.js';
import { loadConfig, type Config } from './config.js';
import { CallSummaries } from './core/calls.js';
import { Network } from './core/network.js';
import { runRound } from './core/rounds.js';
import { openDb, type DB } from './db.js';
import { createLlm, type LlmProvider } from './llm/index.js';
import { createMailer, type Mailer } from './mailer.js';
import { systemClock, type Clock } from './util.js';

export interface App {
  config: Config;
  db: DB;
  net: Network;
  calls: CallSummaries;
  oauth: OAuthService;
  mailer: Mailer;
  llm: LlmProvider;
  clock: Clock;
  runRound(): ReturnType<typeof runRound>;
  close(): void;
}

export interface AppOverrides {
  config?: Partial<Config>;
  db?: DB;
  mailer?: Mailer;
  llm?: LlmProvider;
  clock?: Clock;
  fetch?: typeof fetch;
}

export function createApp(o: AppOverrides = {}): App {
  const config = { ...loadConfig(), ...o.config } as Config;
  const db = o.db ?? openDb(config.databasePath);
  const clock = o.clock ?? systemClock;
  const net = new Network(db, config, clock);
  const llm = o.llm ?? createLlm(config.llm);
  const insertCall = db.prepare(
    `INSERT INTO llm_calls (created_at, kind, provider, model, status, latency_ms, prompt_tokens, completion_tokens, total_tokens, cost_usd, error)
     VALUES (@created_at, @kind, @provider, @model, @status, @latency_ms, @prompt_tokens, @completion_tokens, @total_tokens, @cost_usd, @error)`,
  );
  llm.onCall = (r) => {
    insertCall.run({ prompt_tokens: null, completion_tokens: null, total_tokens: null, cost_usd: null, error: null, ...r, created_at: clock() });
  };
  const mailer = o.mailer ?? createMailer(config.mailer);
  net.mailer = mailer;
  const calls = new CallSummaries(net, llm);
  const oauth = new OAuthService(db, config, o.fetch ?? fetch);
  return {
    config,
    db,
    net,
    calls,
    oauth,
    mailer,
    llm,
    clock,
    runRound: async () => {
      calls.sweep();
      return runRound(net, llm);
    },
    close: () => db.close(),
  };
}

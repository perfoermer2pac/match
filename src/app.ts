import { OAuthService } from './auth/oauth.js';
import { loadConfig, type Config } from './config.js';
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
  const mailer = o.mailer ?? createMailer(config.mailer);
  const oauth = new OAuthService(db, config, o.fetch ?? fetch);
  return {
    config,
    db,
    net,
    oauth,
    mailer,
    llm,
    clock,
    runRound: () => runRound(net, llm),
    close: () => db.close(),
  };
}

import { createApp } from './app.js';
import { createHttpApp } from './http.js';

const app = createApp();
const { http } = createHttpApp(app);

const server = http.listen(app.config.port, app.config.host, () => {
  console.log(`Agent Net MCP: http://${app.config.host}:${app.config.port}/mcp`);
  console.log(`LLM: ${app.llm.name}${app.llm.isMock ? '  (MOCK - no real AI, set LLM_API_KEY/OPENROUTER_API_KEY)' : ''}`);
  console.log(`Login methods: email${app.oauth.enabledProviders().map((p) => ', ' + p).join('')}`);
  if (app.config.mailer.kind === 'console') console.log('Mailer: DEV console (codes are printed here, nothing is sent)');
});

let timer: NodeJS.Timeout | undefined;
if (app.config.roundIntervalMinutes > 0) {
  timer = setInterval(() => {
    app.runRound().then(
      (s) => console.log('round', JSON.stringify(s)),
      (e) => console.error('round failed', e),
    );
  }, app.config.roundIntervalMinutes * 60_000);
}

// Lazy timers of the call summary (unanswered consents, raw transcripts past retention) also run hourly.
const sweeper = setInterval(() => {
  try {
    app.calls.sweep();
  } catch (e) {
    console.error('sweep failed', e);
  }
}, 3600_000);
sweeper.unref();

function shutdown() {
  if (timer) clearInterval(timer);
  clearInterval(sweeper);
  server.close(() => {
    app.close();
    process.exit(0);
  });
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

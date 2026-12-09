// Runs one matching round. Cron example (every hour; frequency is respected per person):
//   0 * * * *  cd /path/to/agent-net && npm run round >> data/rounds.log 2>&1
import { createApp } from '../app.js';

const app = createApp();
console.log(`[round] LLM: ${app.llm.name}${app.llm.isMock ? ' (MOCK)' : ''}`);
const stats = await app.runRound(); // sweeps expired call consents and raw transcripts first
const swept = app.calls.sweep(); // and again after the round: the cron job alone must keep the retention promise
console.log(JSON.stringify({ ...stats, call_sweep: swept }, null, 2));
app.close();

// Runs one matching round. Cron example (every hour; frequency is respected per person):
//   0 * * * *  cd /path/to/agent-net && npm run round >> data/rounds.log 2>&1
import { createApp } from '../app.js';

const app = createApp();
console.log(`[round] LLM: ${app.llm.name}${app.llm.isMock ? ' (MOCK)' : ''}`);
const stats = await app.runRound();
console.log(JSON.stringify(stats, null, 2));
app.close();

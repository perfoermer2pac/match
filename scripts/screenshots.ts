// Dev tooling: headless screenshots of the admin panel (own headless browser, not a shared desktop).
// Usage: BASE_URL=http://127.0.0.1:8787 ADMIN_PASSWORD=... npm run screenshots
// Uses a locally installed Chrome/Chromium (CHROME_PATH, default /usr/bin/google-chrome).
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright-core';

const base = (process.env.BASE_URL || 'http://127.0.0.1:8787').replace(/\/$/, '');
const password = process.env.ADMIN_PASSWORD || process.env.ADMIN_TOKEN;
if (!password) {
  console.error('Set ADMIN_PASSWORD (or ADMIN_TOKEN) for the running server');
  process.exit(1);
}
const outDir = path.resolve(process.env.OUT_DIR || 'screenshots');
fs.mkdirSync(outDir, { recursive: true });

const browser = await chromium.launch({ executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome', headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
const saved: string[] = [];
const shot = async (name: string) => {
  await page.waitForLoadState('networkidle');
  await page.waitForTimeout(300);
  const file = path.join(outDir, `${name}.png`);
  await page.screenshot({ path: file, fullPage: true });
  saved.push(file);
};

await page.goto(`${base}/admin/login`);
await shot('00-login');
await page.fill('input[name=password]', password);
await Promise.all([page.waitForURL(`${base}/admin/`), page.click('button[type=submit]')]);
await page.waitForSelector('h1');
await shot('01-dashboard');

for (const [name, hash] of [
  ['02-users', '#/users'],
  ['04-matches', '#/matches'],
  ['05-rounds', '#/rounds'],
  ['06-reports', '#/reports?status=all'],
  ['07-llm-log', '#/llm'],
  ['09-status', '#/status'],
  ['10-metrics', '#/metrics'],
  ['11-tokens', '#/tokens'],
  ['12-exports', '#/exports'],
] as const) {
  await page.goto(`${base}/admin/${hash}`);
  await page.waitForSelector('h1');
  await shot(name);
}

// user detail: the first user that has matches
await page.goto(`${base}/admin/#/users`);
await page.waitForSelector('tr.click');
const rows = await page.$$('tr.click');
let opened = false;
for (const r of rows) {
  const matchesCell = await r.$eval('td:nth-child(9)', (td) => td.textContent?.trim() ?? '0');
  if (Number(matchesCell) > 0) {
    await r.click();
    opened = true;
    break;
  }
}
if (!opened) await rows[0].click();
await page.waitForSelector('text=Matches history');
await shot('03-user-detail');

await page.goto(`${base}/admin/#/audit`);
await page.waitForSelector('h1');
await shot('08-audit');

await browser.close();
console.log(saved.join('\n'));

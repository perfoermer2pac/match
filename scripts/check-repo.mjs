#!/usr/bin/env node
// Repo hygiene gate used by `npm run lint` and CI:
//   1. no secrets in tracked files (or, with --diff <ref>, in the lines a branch adds)
//   2. no forbidden words in product code and texts
//   3. no .env / database / key files tracked
// Usage: node scripts/check-repo.mjs [--diff origin/master]
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const git = (...args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
const diffIdx = process.argv.indexOf('--diff');
const diffRef = diffIdx > -1 ? process.argv[diffIdx + 1] : null;

/** [name, regex]. Real-looking values only; empty `KEY=` lines in .env.example are fine. */
const SECRET_PATTERNS = [
  ['OpenRouter key', /sk-or-v1-[A-Za-z0-9]{20,}/],
  ['OpenAI-style key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}/],
  ['GitHub token', /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,}/],
  ['Resend key', /\bre_[A-Za-z0-9]{20,}/],
  ['AWS access key', /\bAKIA[0-9A-Z]{16}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['Private key block', /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY/],
  ['Authorization header with a long value', /Authorization['"]?\s*[:=]\s*['"`]?(?:Basic|Bearer)\s+[A-Za-z0-9+/_=.-]{24,}(?<!\$\{[^}]*)/],
  ['URL with credentials', /https?:\/\/[^\s/:@]+:[^\s/@]{6,}@(?!example)/],
  ['Assigned secret value', /\b(?:[A-Z][A-Z0-9_]*_(?:KEY|TOKEN|SECRET|PASSWORD)|PASSWORD)\s*=\s*['"]?(?!['"]?$)(?!.*(?:example|changeme|your|xxx|<|\$\{|\$\(|test|dummy|placeholder|\.\.\.))[A-Za-z0-9+/_=.-]{16,}/],
];

// Forbidden in product code and texts (spec rule). Russian forms only; this file is excluded from the scan.
const FORBIDDEN = [/ферм[а-яё]*/i, /\bбот(?:ы|ов|ам|ами|ах)\b/i, /размечен[а-яё]*/i, /автопостинг[а-яё]*/i];
const FORBIDDEN_SCOPE = /^(?:src\/|docs\/|README\.md$|DEPLOY\.md$|deploy\/|\.env\.example$|scripts\/(?!check-repo\.mjs$))/;

const BAD_FILES = [/(^|\/)\.env(\.|$)(?!example$)/, /\.(?:db|sqlite3?)(?:-wal|-shm)?$/, /(^|\/)id_(?:rsa|ed25519|ecdsa)/, /\.pem$/, /(^|\/)node_modules\//];

const problems = [];
const SELF = 'scripts/check-repo.mjs';

function scanText(file, text, lineNos) {
  if (file === SELF) return;
  const lines = text.split('\n');
  lines.forEach((line, i) => {
    if (line.includes('check-repo:ignore')) return; // deliberate fixture value, must be a made-up one
    const where = `${file}:${lineNos ? lineNos[i] : i + 1}`;
    for (const [name, re] of SECRET_PATTERNS) {
      if (re.test(line)) problems.push(`secret? ${name}: ${where}`);
    }
    if (FORBIDDEN_SCOPE.test(file)) {
      for (const re of FORBIDDEN) if (re.test(line)) problems.push(`forbidden word ${re}: ${where}`);
    }
  });
}

if (diffRef) {
  // only lines added by this branch
  const out = git('diff', '--unified=0', '--no-color', `${diffRef}...HEAD`);
  let file = null;
  let lineNo = 0;
  const buckets = new Map();
  for (const line of out.split('\n')) {
    if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '');
    else if (line.startsWith('@@')) lineNo = Number(/\+(\d+)/.exec(line)?.[1] ?? 0) - 1;
    else if (line.startsWith('+') && file && file !== '/dev/null') {
      lineNo++;
      if (!buckets.has(file)) buckets.set(file, { text: [], nos: [] });
      buckets.get(file).text.push(line.slice(1));
      buckets.get(file).nos.push(lineNo);
    }
  }
  for (const [f, b] of buckets) scanText(f, b.text.join('\n'), b.nos);
  for (const f of git('diff', '--name-only', `${diffRef}...HEAD`).split('\n').filter(Boolean)) {
    if (BAD_FILES.some((re) => re.test(f)) && !f.endsWith('.env.example')) problems.push(`file must not be committed: ${f}`);
  }
} else {
  for (const f of git('ls-files', '-z').split('\0').filter(Boolean)) {
    if (BAD_FILES.some((re) => re.test(f)) && !f.endsWith('.env.example')) problems.push(`file must not be committed: ${f}`);
    if (!fs.existsSync(f) || /\.(png|jpg|ico|woff2?|zip|gz)$/i.test(f) || f === 'package-lock.json') continue;
    scanText(f, fs.readFileSync(f, 'utf8'));
  }
}

if (problems.length) {
  console.error(`check-repo: ${problems.length} problem(s)\n` + problems.map((p) => '  - ' + p).join('\n'));
  process.exit(1);
}
console.log(`check-repo: ok (${diffRef ? `diff vs ${diffRef}` : 'all tracked files'})`);

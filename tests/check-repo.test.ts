import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = path.resolve(import.meta.dirname, '../scripts/check-repo.mjs');
let repo: string;

const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', ...a], { cwd: repo, encoding: 'utf8' });
const check = (...args: string[]) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd: repo, encoding: 'utf8' });
function put(file: string, text: string) {
  fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
  fs.writeFileSync(path.join(repo, file), text);
  git('add', '-A');
}

// Built at run time so this test file itself never contains a key-shaped or forbidden string.
const FAKE_KEY = 'sk-or-v1-' + 'a1b2c3d4'.repeat(6);
const FAKE_GH = 'ghp_' + 'Ab1'.repeat(14);
const BAD_WORD = 'ф' + 'ерм' + 'а';

beforeAll(() => {
  repo = fs.mkdtempSync(path.join(os.tmpdir(), 'larp-check-'));
  git('init', '-q', '-b', 'master');
  put('src/ok.ts', 'export const x = 1;\n');
  put('.env.example', 'OPENROUTER_API_KEY=\nADMIN_PASSWORD=\nRESEND_API_KEY=\n');
  git('commit', '-q', '-m', 'base');
});
afterAll(() => fs.rmSync(repo, { recursive: true, force: true }));

describe('check-repo gate', () => {
  it('passes on a clean repo with an empty .env.example', () => {
    const r = check();
    expect(r.status, r.stderr).toBe(0);
  });

  it('catches key-shaped secrets, tokens and assigned secret values', () => {
    put('src/leak1.ts', `const k = '${FAKE_KEY}';\n`);
    put('src/leak2.ts', `const t = '${FAKE_GH}';\n`);
    put('deploy/env.sh', 'export ADMIN_PASSWORD=Sup3rS3cretValue12345\n'); // check-repo:ignore
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('OpenRouter key: src/leak1.ts:1');
    expect(r.stderr).toContain('GitHub token: src/leak2.ts:1');
    expect(r.stderr).toContain('Assigned secret value: deploy/env.sh:1');
    expect(r.stderr).not.toContain(FAKE_KEY); // the report never echoes the value
    git('rm', '-q', '-f', 'src/leak1.ts', 'src/leak2.ts', 'deploy/env.sh');
  });

  it('allows placeholders and variable references', () => {
    put('deploy/ok.sh', 'export ADMIN_PASSWORD="${ADMIN_PASSWORD}"\nADMIN_TOKEN=changeme-changeme-changeme\nOPENROUTER_API_KEY=your-key-goes-here-1234567890\n');
    const r = check();
    expect(r.status, r.stderr).toBe(0);
  });

  it('forbids .env and database files and the banned words in product code', () => {
    put('.env', 'X=1\n');
    put('data/a.db', 'x');
    put('src/text.ts', `export const t = 'our ${BAD_WORD}';\n`);
    const r = check();
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('file must not be committed: .env');
    expect(r.stderr).toContain('file must not be committed: data/a.db');
    expect(r.stderr).toContain('forbidden word');
    git('rm', '-q', '-f', '--cached', '.env', 'data/a.db', 'src/text.ts');
    fs.rmSync(path.join(repo, 'src/text.ts'));
  });

  it('in --diff mode checks only what the branch adds', () => {
    put('deploy/ok.sh', 'echo old\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'second');
    git('checkout', '-q', '-b', 'feat');
    put('src/new.ts', `const k = '${FAKE_KEY}';\n`);
    git('commit', '-q', '-m', 'leak');
    const bad = check('--diff', 'master');
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('src/new.ts:1');
    git('checkout', '-q', 'master');
    git('checkout', '-q', '-b', 'feat2');
    put('src/fine.ts', 'export const y = 2;\n');
    git('commit', '-q', '-m', 'fine');
    const good = check('--diff', 'master');
    expect(good.status, good.stderr).toBe(0);
  });
});

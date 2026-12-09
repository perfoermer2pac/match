import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { backupDb } from '../src/backup.js';
import { openDb } from '../src/db.js';

let dir: string;
let dbFile: string;

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'larp-backup-'));
  dbFile = path.join(dir, 'live.db');
  const db = openDb(dbFile);
  const ins = db.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)');
  for (let i = 0; i < 25; i++) ins.run(`usr_${i}`, `u${i}@example.com`, 1);
  db.close();
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('database backup', () => {
  it('copies a live (open, WAL) database consistently, verifies it and compresses it', async () => {
    const live = openDb(dbFile); // keep it open like the running service
    live.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)').run('usr_live', 'live@example.com', 2);
    const out = path.join(dir, 'b1');
    const r = await backupDb({ dbPath: dbFile, outDir: out, label: 'Pre Deploy!' });
    expect(r.file).toMatch(/larp-\d{8}-\d{6}-pre-deploy\.db\.gz$/);
    expect(r.tables.users).toBe(26); // includes the row written just before, still in the WAL
    expect(r.schemaVersion).toBeGreaterThanOrEqual(2);
    expect((fs.statSync(r.file).mode & 0o777).toString(8)).toBe('600');
    expect((fs.statSync(out).mode & 0o777).toString(8)).toBe('700');

    const restored = path.join(dir, 'restored.db');
    fs.writeFileSync(restored, zlib.gunzipSync(fs.readFileSync(r.file)));
    const c = new Database(restored, { readonly: true });
    expect((c.prepare('SELECT COUNT(*) AS c FROM users').get() as any).c).toBe(26);
    expect(c.pragma('integrity_check', { simple: true })).toBe('ok');
    c.close();
    // the live database is untouched and still writable
    live.prepare('INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)').run('usr_after', 'after@example.com', 3);
    live.close();
  });

  it('keeps only the newest N backups and ignores unrelated files', async () => {
    const out = path.join(dir, 'b2');
    fs.mkdirSync(out);
    fs.writeFileSync(path.join(out, 'notes.txt'), 'keep me');
    for (let i = 0; i < 5; i++) await backupDb({ dbPath: dbFile, outDir: out, keep: 3, gzip: false, now: new Date(Date.UTC(2026, 11, 1 + i, 10, 0, 0)) });
    const files = fs.readdirSync(out).sort();
    expect(files).toEqual(['larp-20261203-100000.db', 'larp-20261204-100000.db', 'larp-20261205-100000.db', 'notes.txt']);
  });

  it('refuses a missing database and never overwrites an existing backup', async () => {
    await expect(backupDb({ dbPath: path.join(dir, 'nope.db'), outDir: path.join(dir, 'b3') })).rejects.toThrow(/not found/);
    const out = path.join(dir, 'b4');
    const now = new Date(Date.UTC(2026, 11, 9, 1, 2, 3));
    await backupDb({ dbPath: dbFile, outDir: out, now });
    await expect(backupDb({ dbPath: dbFile, outDir: out, now })).rejects.toThrow(/already exists/);
  });

  it('works as a CLI that prints one JSON line without data', () => {
    const out = path.join(dir, 'b5');
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/backup.ts', '--out', out, '--keep', '2'], {
      cwd: path.resolve(import.meta.dirname, '..'),
      env: { PATH: process.env.PATH, DATABASE_PATH: dbFile },
      encoding: 'utf8',
    });
    expect(r.status, r.stderr).toBe(0);
    const j = JSON.parse(r.stdout.trim());
    expect(j).toMatchObject({ ok: true });
    expect(r.stdout).not.toContain('@example.com');
    const bad = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli/backup.ts'], { cwd: path.resolve(import.meta.dirname, '..'), env: { PATH: process.env.PATH }, encoding: 'utf8' });
    expect(bad.status).toBe(2);
    void execFileSync;
  });
});

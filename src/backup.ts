import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';

export interface BackupOptions {
  /** Live database file. */
  dbPath: string;
  /** Directory for backups (created, mode 0700). */
  outDir: string;
  /** Keep this many newest backups, delete older ones. 0 = keep all. */
  keep?: number;
  /** Gzip the copy (default true). */
  gzip?: boolean;
  /** Label put into the file name, for example "pre-deploy". */
  label?: string;
  now?: Date;
}

export interface BackupResult {
  file: string;
  bytes: number;
  schemaVersion: number;
  tables: Record<string, number>;
  pruned: string[];
}

const NAME = /^larp-\d{8}-\d{6}(?:-[a-z0-9-]+)?\.db(?:\.gz)?$/;

/**
 * Consistent online backup of the SQLite database using SQLite's own backup API (safe while the service
 * is running and writing, unlike copying the file). The copy is checked with `integrity_check`
 * before it is kept, and the live database is never modified.
 */
export async function backupDb(o: BackupOptions): Promise<BackupResult> {
  if (!fs.existsSync(o.dbPath)) throw new Error(`Database file not found: ${o.dbPath}`);
  fs.mkdirSync(o.outDir, { recursive: true, mode: 0o700 });
  const d = o.now ?? new Date();
  const p = (n: number, w = 2) => String(n).padStart(w, '0');
  const stamp = `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}`;
  const slug = (o.label ?? '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30);
  const label = slug ? `-${slug}` : '';
  const plain = path.join(o.outDir, `larp-${stamp}${label}.db`);
  if (fs.existsSync(plain) || fs.existsSync(`${plain}.gz`)) throw new Error(`Backup already exists: ${plain}`);

  const src = new Database(o.dbPath, { fileMustExist: true });
  try {
    await src.backup(plain);
  } catch (e) {
    fs.rmSync(plain, { force: true });
    throw e;
  } finally {
    src.close();
  }

  // The copy is a standalone single file: switch it out of WAL so no -wal/-shm sidecars are left next to it.
  const copy = new Database(plain);
  copy.pragma('journal_mode = DELETE');
  let schemaVersion: number;
  const tables: Record<string, number> = {};
  try {
    const check = copy.pragma('integrity_check', { simple: true });
    if (check !== 'ok') throw new Error(`Backup integrity_check failed: ${String(check)}`);
    schemaVersion = copy.pragma('user_version', { simple: true }) as number;
    for (const t of ['users', 'profiles', 'matches', 'api_tokens']) {
      const exists = copy.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(t);
      if (exists) tables[t] = (copy.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as { c: number }).c;
    }
  } catch (e) {
    copy.close();
    fs.rmSync(plain, { force: true });
    throw e;
  }
  copy.close();

  let file = plain;
  if (o.gzip !== false) {
    file = `${plain}.gz`;
    await pipeline(fs.createReadStream(plain), zlib.createGzip({ level: 9 }), fs.createWriteStream(file, { mode: 0o600 }));
    fs.rmSync(plain);
  } else {
    fs.chmodSync(plain, 0o600);
  }

  const pruned: string[] = [];
  if (o.keep && o.keep > 0) {
    const all = fs
      .readdirSync(o.outDir)
      .filter((f) => NAME.test(f))
      .sort(); // names start with a UTC timestamp, so name order is time order
    for (const f of all.slice(0, Math.max(0, all.length - o.keep))) {
      fs.rmSync(path.join(o.outDir, f));
      pruned.push(f);
    }
  }
  return { file, bytes: fs.statSync(file).size, schemaVersion, tables, pruned };
}

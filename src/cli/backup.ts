// Online backup of the SQLite database. Usage:
//   npm run backup -- --out /var/backups/0xlarp-mcp [--keep 14] [--label pre-deploy] [--no-gzip]
// The database path comes from DATABASE_PATH like for the server. Prints one JSON line, never any data.
import { backupDb } from '../backup.js';
import { loadConfig } from '../config.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
}

const out = arg('out');
if (!out) {
  console.error('Usage: backup --out <dir> [--keep N] [--label text] [--no-gzip]');
  process.exit(2);
}
try {
  const r = await backupDb({
    dbPath: loadConfig().databasePath,
    outDir: out,
    keep: arg('keep') ? Number(arg('keep')) : undefined,
    label: arg('label'),
    gzip: !process.argv.includes('--no-gzip'),
  });
  console.log(JSON.stringify({ ok: true, ...r }));
} catch (e) {
  console.error(JSON.stringify({ ok: false, error: (e as Error).message }));
  process.exit(1);
}

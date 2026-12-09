import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface VersionInfo {
  name: string;
  version: string;
  /** Release id written by the deploy script (RELEASE file next to package.json) or RELEASE_ID / GIT_SHA from the environment. */
  release: string | null;
}

export function readVersion(env: NodeJS.ProcessEnv = process.env): VersionInfo {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  let name = 'agent-net';
  let version = '0.0.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    name = pkg.name ?? name;
    version = pkg.version ?? version;
  } catch {
    /* keep defaults */
  }
  let release: string | null = env.RELEASE_ID || env.GIT_SHA || null;
  if (!release) {
    try {
      release = fs.readFileSync(path.join(root, 'RELEASE'), 'utf8').trim() || null;
    } catch {
      /* no release file in dev */
    }
  }
  return { name, version, release };
}

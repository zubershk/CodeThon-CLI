import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';

/**
 * Load `.env` then `.env.local` from `startDir` without ever
 * overriding variables already present in the process environment
 * (#282). A checked-in dotfile in an untrusted repo must not be able
 * to replace the caller's provider keys or base URLs.
 *
 * Precedence: real environment > `.env.local` > `.env`.
 */
export function loadDotenv(startDir: string, env: NodeJS.ProcessEnv = process.env): void {
  const fromShell = new Set(Object.keys(env));
  for (const file of ['.env', '.env.local']) {
    const candidate = path.join(startDir, file);
    if (!fs.existsSync(candidate)) continue;
    const parsed = dotenv.parse(fs.readFileSync(candidate));
    for (const [key, value] of Object.entries(parsed)) {
      // Keys already exported by the shell win; keys set by `.env`
      // may still be layered over by `.env.local`.
      if (fromShell.has(key)) continue;
      env[key] = value;
    }
  }
}

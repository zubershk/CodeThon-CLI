import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const SRC = path.join(__dirname, '..', 'src');

/** Recursively collect .ts files under src/. */
function collect(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...collect(full));
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('ESM source guard', () => {
  it('no dynamic require() calls in src/**/*.ts (throws "Dynamic require is not supported" in the ESM dist build)', () => {
    // features/test-agent.ts embeds a mocha scaffold template string that
    // legitimately contains require('mocha')/require('assert') as text.
    const offenders: string[] = [];
    for (const file of collect(SRC)) {
      const rel = path.relative(SRC, file);
      const text = fs.readFileSync(file, 'utf-8');
      for (const match of text.matchAll(/\brequire\s*\(/g)) {
        const lineStart = text.lastIndexOf('\n', match.index) + 1;
        const line = text.slice(lineStart, text.indexOf('\n', match.index)).trim();
        if (rel === path.join('features', 'test-agent.ts') && line.includes('const { describe, it }')) continue;
        offenders.push(`${rel}: ${line.slice(0, 100)}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

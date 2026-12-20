import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { GLYPHS, formatElapsed } from '../src/ui/glyphs';

/**
 * UI grammar guards: one canonical marker set, no doubled markers, and the
 * README's "Terminal UI" table staying in sync with the code. Cheap products
 * drift here; expensive ones don't.
 */

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const readRepo = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), 'utf-8');

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

describe('UI grammar', () => {
  it('README documents every canonical status glyph', () => {
    const readme = readRepo('README.md');
    for (const glyph of [GLYPHS.success, GLYPHS.warning, GLYPHS.error, GLYPHS.active, GLYPHS.info]) {
      expect(readme, glyph).toContain(`\`${glyph}\``);
    }
  });

  it('no logged message embeds a second status marker after the logger prefix', () => {
    // logger.info('◆ ...') renders "▶ ◆ ..." -- two markers doing one job.
    const offenders: string[] = [];
    const marker = `[${Object.values(GLYPHS).join('')}]`;
    const callPattern = new RegExp(`logger\\.(info|success|warn|error|highlight)\\(\\s*[\`'"]${marker}`);
    for (const file of sourceFiles(path.join(repoRoot, 'apps/cli/src'))) {
      fs.readFileSync(file, 'utf-8')
        .split('\n')
        .forEach((line, i) => {
          if (callPattern.test(line)) offenders.push(`${path.relative(repoRoot, file)}:${i + 1}: ${line.trim()}`);
        });
    }
    expect(offenders).toEqual([]);
  });

  it('formatElapsed is compact, human, and empty under a second', () => {
    expect(formatElapsed(0)).toBe('');
    expect(formatElapsed(999)).toBe('');
    expect(formatElapsed(1000)).toBe('1s');
    expect(formatElapsed(59_400)).toBe('59s');
    expect(formatElapsed(61_000)).toBe('1m 1s');
    expect(formatElapsed(3_725_000)).toBe('62m 5s');
  });
});

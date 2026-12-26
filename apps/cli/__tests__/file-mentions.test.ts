import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { expandFileMentions } from '../src/utils/file-mentions';
import { renderAgentsMd, writeAgentsMdIfMissing } from '../src/commands/init';

let dir = '';

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-mentions-'));
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'export const a = 1;\n');
  fs.writeFileSync(path.join(dir, 'big.txt'), 'x'.repeat(70 * 1024));
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3]));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('expandFileMentions', () => {
  it('inlines an existing workspace file with its relative path', () => {
    const out = expandFileMentions('explain @src/a.ts please', dir);
    expect(out).toContain('<file path="src/a.ts">');
    expect(out).toContain('export const a = 1;');
    expect(out).toContain('explain ');
  });

  it('preserves trailing punctuation after the mention', () => {
    const out = expandFileMentions('see @src/a.ts.', dir);
    expect(out).toContain('</file>.');
  });

  it('leaves @agent preset mentions and unknown tokens untouched', () => {
    const out = expandFileMentions('@plan review @nope/missing.ts', dir);
    expect(out).toBe('@plan review @nope/missing.ts');
  });

  it('never escapes the workspace via ../ or absolute paths', () => {
    const outside = path.join(os.tmpdir(), 'outside-secret.txt');
    fs.writeFileSync(outside, 'secret');
    try {
      expect(expandFileMentions('look @../outside-secret.txt', dir)).toBe('look @../outside-secret.txt');
      expect(expandFileMentions(`look @${outside}`, dir)).toBe(`look @${outside}`);
    } finally {
      fs.rmSync(outside, { force: true });
    }
  });

  it('skips oversized and binary files', () => {
    expect(expandFileMentions('@big.txt', dir)).toBe('@big.txt');
    expect(expandFileMentions('@bin.dat', dir)).toBe('@bin.dat');
  });

  it('text without mentions is returned unchanged', () => {
    expect(expandFileMentions('plain prompt, no mentions', dir)).toBe('plain prompt, no mentions');
  });
});

describe('writeAgentsMdIfMissing (/init)', () => {
  const project = {
    idea: 'my app',
    stack: 'Next.js',
    timeline: '24h',
    experienceLevel: 'advanced',
    model: 'openai · gpt-4o',
  };

  it('renders stack/timeline/model scaffold', () => {
    const md = renderAgentsMd(project);
    expect(md).toContain('# my app');
    expect(md).toContain('- Stack: Next.js');
    expect(md).toContain('- Timeline: 24h');
  });

  it('writes AGENTS.md once and never clobbers existing instructions', () => {
    expect(writeAgentsMdIfMissing(dir, project)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf-8')).toContain('# my app');
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'custom\n');
    expect(writeAgentsMdIfMissing(dir, project)).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf-8')).toBe('custom\n');
  });

  it('skips when CLAUDE.md already exists', () => {
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), 'existing\n');
    expect(writeAgentsMdIfMissing(dir, project)).toBe(false);
    expect(fs.existsSync(path.join(dir, 'AGENTS.md'))).toBe(false);
  });
});

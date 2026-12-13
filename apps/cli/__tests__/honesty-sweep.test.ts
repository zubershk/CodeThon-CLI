import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { showCategorizedHelp } from '../src/utils/help';
import { logger } from '../src/utils/logger';

/**
 * Honesty guards (P3-16, #109): every advertised control works or is
 * removed. These tests pin the sweep outcomes so fake controls and
 * dishonest flag copy cannot creep back unnoticed. The grep audit
 * itself lives in the PR body.
 */

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const readRepo = (rel: string) => fs.readFileSync(path.join(repoRoot, rel), 'utf-8');

function captureConsoleLog(fn: () => void): string {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  };
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines.join('\n');
}

describe('help text honesty (#109)', () => {
  it('categorized help lists --print and describes --tui as the no-op it is', () => {
    const text = captureConsoleLog(() => showCategorizedHelp());
    expect(text).toContain('--print');
    expect(text).toContain('no-op');
    expect(text).not.toContain('terminal workspace when supported');
    expect(text).not.toContain('execution workspace');
  });
});

describe('--debug wiring (#109)', () => {
  const saved = process.env.CODETHON_DEBUG;
  afterEach(() => {
    if (saved === undefined) delete process.env.CODETHON_DEBUG;
    else process.env.CODETHON_DEBUG = saved;
  });

  it('logger.debug is silent by default and emits under CODETHON_DEBUG=1', () => {
    delete process.env.CODETHON_DEBUG;
    expect(captureConsoleLog(() => logger.debug('diagnostic one'))).toBe('');

    process.env.CODETHON_DEBUG = '1';
    expect(captureConsoleLog(() => logger.debug('diagnostic two'))).toContain('diagnostic two');
  });
});

describe('README honesty guards (#109)', () => {
  const readmes = ['README.md', 'apps/cli/README.md'];

  it('neither README advertises the deleted drawer controls or unused icons', () => {
    for (const rel of readmes) {
      const text = readRepo(rel);
      expect(text, rel).not.toContain('Mission Control');
      expect(text, rel).not.toContain('Context Inspector');
      expect(text, rel).not.toContain('Diff Inspector');
      expect(text, rel).not.toContain('agent matrix');
      expect(text, rel).not.toContain('`Ctrl+M`');
      expect(text, rel).not.toContain('`Ctrl+T`');
      expect(text, rel).not.toContain('`Ctrl+I`');
      expect(text, rel).not.toContain('`Ctrl+A`');
      expect(text, rel).not.toContain('▣');
      expect(text, rel).not.toContain('OLED autonomous workspace');
      expect(text, rel).not.toContain('inside one terminal screen');
    }
  });

  it('both READMEs document the real display modes and legacy env no-ops', () => {
    for (const rel of readmes) {
      const text = readRepo(rel);
      expect(text, rel).toContain('CODETHON_SCREEN_READER');
      expect(text, rel).toContain('CODETHON_REDUCED_MOTION');
      expect(text, rel).toContain('--print');
      expect(text, rel).toContain('CODETHON_FULLSCREEN');
      expect(text, rel).toContain('have no effect');
    }
  });

  it('both READMEs document the P4 extensibility surface honestly', () => {
    for (const rel of readmes) {
      const text = readRepo(rel);
      expect(text, rel).toContain('mcp.json');
      expect(text, rel).toContain('Stdio transport only');
      expect(text, rel).toContain('ct approvals');
      expect(text, rel).toContain('CODETHON_BASE_URL');
      expect(text, rel).toContain('task');
      // Name scrub (#122 chore): the external reference name must not
      // appear anywhere in tracked docs (built dynamically so this
      // test file itself stays clean).
      const forbidden = ['open', 'code'].join('');
      expect(text.toLowerCase(), rel).not.toContain(forbidden);
    }
    const roadmap = readRepo('docs/ROADMAP.md');
    expect(roadmap).toContain('| Complete | Extensibility:');
    expect(roadmap.toLowerCase()).not.toContain(['open', 'code'].join(''));
  });

  it('help lists approvals (registry-driven) and index wires MCP + approvals', () => {
    const text = captureConsoleLog(() => showCategorizedHelp());
    expect(text).toContain('approvals');
    const index = readRepo('apps/cli/src/index.ts');
    expect(index).toContain("'approvals'");
    const executeSrc = readRepo('apps/cli/src/commands/execute.ts');
    expect(executeSrc).toContain('loadMcpServers');
  });

  it('index.ts flag copy matches behavior (--tui no-op, --debug wired)', () => {
    const index = readRepo('apps/cli/src/index.ts');
    expect(index).toContain('accepted for compatibility (no-op');
    expect(index).toContain("process.env.CODETHON_DEBUG = '1'");
    expect(index).not.toContain('force the terminal workspace');
    expect(index).not.toContain('opening the OLED workspace');
  });
});

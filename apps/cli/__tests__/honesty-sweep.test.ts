import fs from 'fs';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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

function captureStdout(fn: () => void): string {
  const chunks: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    chunks.push(args.map(String).join(' '));
  });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as never);
  try {
    fn();
  } finally {
    logSpy.mockRestore();
    writeSpy.mockRestore();
  }
  return chunks.join('\n');
}

describe('help text honesty (#109)', () => {
  it('categorized help lists --print and describes --tui as the opt-in renderer it is', () => {
    const text = captureStdout(() => showCategorizedHelp());
    expect(text).toContain('--print');
    expect(text).toContain('fullscreen execute renderer (opt-in');
    expect(text).not.toContain('no-op');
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
    expect(captureStdout(() => logger.debug('diagnostic one'))).toBe('');

    process.env.CODETHON_DEBUG = '1';
    expect(captureStdout(() => logger.debug('diagnostic two'))).toContain('diagnostic two');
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

  it('help lists approvals (registry-driven) and the CLI wires MCP + approvals', () => {
    const text = captureStdout(() => showCategorizedHelp());
    expect(text).toContain('approvals');
    // ADR 0007: the inspect group (incl. approvals) moved out of index.ts.
    const registration = readRepo('apps/cli/src/cli/inspect-commands.ts');
    expect(registration).toContain("'approvals'");
    expect(readRepo('apps/cli/src/index.ts')).toContain('registerInspectCommands(program,');
    const executeSrc = readRepo('apps/cli/src/commands/execute.ts');
    expect(executeSrc).toContain('loadMcpServers');
  });

  it('index.ts flag copy matches behavior (--tui opt-in fullscreen, --debug wired)', () => {
    const index = readRepo('apps/cli/src/index.ts');
    expect(index).toContain('fullscreen execute renderer (opt-in');
    expect(index).toContain("process.env.CODETHON_DEBUG = '1'");
    expect(index).not.toContain('force the terminal workspace');
    expect(index).not.toContain('opening the OLED workspace');
  });

  it('ct help flag copy matches behavior (--tui is not a no-op)', () => {
    const help = readRepo('apps/cli/src/utils/help.ts');
    expect(help).toContain('fullscreen execute renderer (opt-in');
    expect(help).not.toContain('accepted for compatibility');
    expect(help).not.toContain('always scrollback');
  });
});

describe('P5 quality-gate wiring (#139)', () => {
  it('gate scripts exist in apps/cli package.json', () => {
    const pkg = JSON.parse(readRepo('apps/cli/package.json')) as { scripts: Record<string, string> };
    expect(pkg.scripts.lint).toContain('oxlint');
    expect(pkg.scripts.format).toContain('prettier');
    expect(pkg.scripts['format:check']).toContain('prettier --check');
    expect(pkg.scripts['test:coverage']).toContain('--coverage');
    expect(pkg.scripts.typecheck).toContain('tsconfig.test.json');
    expect(pkg.scripts.prepack).toContain('npm test');
  });

  it('single root lockfile: no nested lockfile, no recursive postinstall', () => {
    expect(fs.existsSync(path.join(repoRoot, 'apps/cli/package-lock.json'))).toBe(false);
    const rootPkg = JSON.parse(readRepo('package.json')) as {
      workspaces?: string[];
      scripts: Record<string, string>;
    };
    expect(rootPkg.workspaces).toContain('apps/cli');
    expect(rootPkg.scripts.postinstall).toBeUndefined();
  });

  it('CI wires coverage job, install-smoke job, and windows brutal e2e', () => {
    const ci = readRepo('.github/workflows/ci.yml');
    expect(ci).toContain('test:coverage');
    expect(ci).toContain('install-smoke');
    expect(ci).toContain('brutal-e2e.ps1 -Fast');
    expect(ci).toContain('cache-dependency-path: package-lock.json');
  });

  it('ROADMAP marks P5 complete and CONTRIBUTING describes the gates', () => {
    expect(readRepo('docs/ROADMAP.md')).toContain('| Complete | Quality gates:');
    const contrib = readRepo('CONTRIBUTING.md');
    expect(contrib).toContain('npm run lint');
    expect(contrib).toContain('format:check');
    expect(contrib).toContain('npm-workspaces');
  });
});

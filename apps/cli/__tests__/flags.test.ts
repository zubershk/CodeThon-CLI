import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { askYesNo, requireApproval, showDiffAndApprove } from '../src/utils/approval';
import { clampCommandTimeout } from '../src/cil/tools';
import { shellCommand } from '../src/commands/shell';
import { BuildEngine } from '../src/cil/build-engine';

// Approval prompts must fail closed without a terminal; when a developer
// runs the suite interactively those cases are skipped instead of hanging.
const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

let projectDir: string;

beforeAll(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-flags-'));
  fs.writeFileSync(
    path.join(projectDir, 'package.json'),
    JSON.stringify({
      name: 'flags-fixture',
      scripts: { build: `node -e "require('fs').writeFileSync('marker.txt','ran')"` },
    }),
    'utf-8',
  );
});

afterAll(() => {
  fs.rmSync(projectDir, { recursive: true, force: true });
});

describe('clampCommandTimeout', () => {
  it('defaults to 30s for missing/invalid values', () => {
    expect(clampCommandTimeout(undefined)).toBe(30_000);
    expect(clampCommandTimeout('soon')).toBe(30_000);
    expect(clampCommandTimeout(Number.NaN)).toBe(30_000);
  });

  it('clamps LLM-supplied timeouts into [1s, 300s]', () => {
    expect(clampCommandTimeout(0)).toBe(1_000);
    expect(clampCommandTimeout(5_000)).toBe(5_000);
    expect(clampCommandTimeout(999_999_999)).toBe(300_000);
  });
});

describe('approval fail-closed', () => {
  it.skipIf(interactive)('requireApproval denies without a terminal instead of hanging', async () => {
    await expect(
      requireApproval({ type: 'command', description: 'echo hi', details: 'test', risk: 'low' }),
    ).resolves.toBe(false);
  });

  it.skipIf(interactive)('askYesNo answers no without a terminal instead of hanging on EOF', async () => {
    await expect(askYesNo('Proceed?')).resolves.toBe(false);
  });

  it.skipIf(interactive)('showDiffAndApprove denies without a terminal and leaves the file untouched', async () => {
    const file = path.join(projectDir, 'keep.txt');
    fs.writeFileSync(file, 'original\n', 'utf-8');
    await expect(showDiffAndApprove(file, 'changed\n')).resolves.toBe(false);
    expect(fs.readFileSync(file, 'utf-8')).toBe('original\n');
  });
});

describe('runCommand --dry-run', () => {
  it('reports the command without executing it', async () => {
    const marker = path.join(projectDir, 'run-marker.txt');
    const result = await shellCommand(
      ['node', '-e', `require('fs').writeFileSync('${marker.replace(/\\/g, '/')}','ran')`],
      false,
      true,
    );
    expect(result.success).toBe(true);
    expect(result.message).toContain('[DRY RUN]');
    expect(fs.existsSync(marker)).toBe(false);
  });
});

describe('BuildEngine.autoFix flags', () => {
  it('--dry-run runs no build commands and writes nothing', async () => {
    const tokens: string[] = [];
    const engine = new BuildEngine(projectDir, false, true);
    const result = await engine.autoFix((token) => tokens.push(token));
    expect(result.filesFixed).toBe(0);
    expect(tokens.join('')).toContain('[DRY RUN]');
    expect(fs.existsSync(path.join(projectDir, 'marker.txt'))).toBe(false);
  });

  it.skipIf(interactive)('--ask without a terminal cancels before running build checks', async () => {
    const engine = new BuildEngine(projectDir, true, false);
    const result = await engine.autoFix(() => {});
    expect(result.filesFixed).toBe(0);
    expect(result.errors).toContain('Auto-fix cancelled by user');
    expect(fs.existsSync(path.join(projectDir, 'marker.txt'))).toBe(false);
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { StateManager } from '../src/cil/state-manager';
import { TEMPLATES } from '../src/templates/templates';
import { scaffoldCommand } from '../src/commands/scaffold';
import { checkpointCommandWithFlags } from '../src/commands/checkpoint';
import { gitCommandWithFlags } from '../src/commands/git';
import { testGenCommandWithFlags } from '../src/commands/test-gen';
import { RecoverySystem } from '../src/features/recovery';

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const originalCwd = process.cwd();

let tmp: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-flags-cmds-'));
});

afterAll(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

afterEach(() => {
  process.chdir(originalCwd);
});

function listFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(root, full));
    }
  };
  walk(root);
  return out.sort();
}

describe('scaffold --dry-run', () => {
  it('reports the plan without creating the project directory', async () => {
    new StateManager().initProject('Flags Test', 'Next.js', '48h', 'beginner');
    const parent = path.join(tmp, 'scaffold-parent');
    fs.mkdirSync(parent, { recursive: true });

    const result = await scaffoldCommand(parent, TEMPLATES[0].name, { dryRun: true });

    expect(result.success).toBe(true);
    expect(result.message).toContain('[DRY RUN]');
    expect(fs.existsSync(path.join(parent, 'flags-test'))).toBe(false);
  });
});

describe('checkpoint restore flags', () => {
  it('dry-run lists files without restoring; ask-mode non-TTY restores nothing', async () => {
    const work = path.join(tmp, 'checkpoint-work');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'version-1\n', 'utf-8');
    const id = await new RecoverySystem(work).capturePoint('snap');
    fs.writeFileSync(path.join(work, 'src', 'a.ts'), 'version-2\n', 'utf-8');
    process.chdir(work);

    const dry = await checkpointCommandWithFlags(['restore', id], { dryRun: true });
    expect(dry.success).toBe(true);
    expect(fs.readFileSync(path.join(work, 'src', 'a.ts'), 'utf-8')).toBe('version-2\n');

    if (!interactive) {
      const asked = await checkpointCommandWithFlags(['restore', id], { askMode: true });
      expect(asked.success).toBe(false);
      expect(fs.readFileSync(path.join(work, 'src', 'a.ts'), 'utf-8')).toBe('version-2\n');
    }
  });
});

describe('git pr flags', () => {
  it('dry-run creates no branch and opens no PR', async () => {
    const work = path.join(tmp, 'git-work');
    fs.mkdirSync(work, { recursive: true });
    spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: work });
    spawnSync('git', ['config', 'user.email', 'test@example.com'], { cwd: work });
    spawnSync('git', ['config', 'user.name', 'test'], { cwd: work });
    fs.writeFileSync(path.join(work, 'a.txt'), 'change\n');
    spawnSync('git', ['add', '.'], { cwd: work });
    spawnSync('git', ['commit', '-qm', 'init'], { cwd: work });
    fs.writeFileSync(path.join(work, 'a.txt'), 'change-2\n');
    process.chdir(work);

    const result = await gitCommandWithFlags(['pr'], { dryRun: true });

    expect(result.success).toBe(true);
    expect(result.message).toContain('[DRY RUN]');
    const branches = spawnSync('git', ['branch', '--format=%(refname:short)'], { cwd: work, encoding: 'utf-8' })
      .stdout.trim()
      .split('\n');
    expect(branches).toEqual(['main']);
  });
});

describe('test-gen flags', () => {
  it('dry-run mutate writes/runs nothing (generate itself needs a provider, covered by typecheck/manual)', async () => {
    const work = path.join(tmp, 'testgen-work');
    fs.mkdirSync(path.join(work, 'src'), { recursive: true });
    fs.writeFileSync(path.join(work, 'src', 'foo.ts'), 'export const foo = () => 42;\n', 'utf-8');
    process.chdir(work);
    const before = listFiles(work);

    const mutated = await testGenCommandWithFlags(['mutate'], { dryRun: true });
    expect(mutated.success).toBe(true);
    expect(mutated.message).toContain('[DRY RUN]');

    expect(listFiles(work)).toEqual(before);
    expect(fs.readFileSync(path.join(work, 'src', 'foo.ts'), 'utf-8')).toBe('export const foo = () => 42;\n');
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ToolExecutor } from '../src/cil/tools';
import { RecoverySystem } from '../src/features/recovery';
import { replayCommand } from '../src/commands/journal';

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
const originalCwd = process.cwd();

let tmp: string;
let project: string;
let executor: ToolExecutor;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-secret-paths-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(path.join(project, 'config'), { recursive: true });
  fs.writeFileSync(path.join(project, '.env'), 'API_KEY=canary-secret-123\n', 'utf-8');
  fs.writeFileSync(path.join(project, '.env.local'), 'TOKEN=canary-local-456\n', 'utf-8');
  fs.writeFileSync(path.join(project, '.env.example'), 'API_KEY=\n', 'utf-8');
  fs.writeFileSync(path.join(project, 'config', 'credentials.json'), '{"token":"canary-cred-789"}\n', 'utf-8');
  executor = new ToolExecutor(project);
});

afterAll(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

afterEach(() => {
  process.chdir(originalCwd);
});

describe('secret-bearing reads', () => {
  it('denies .env reads without leaking content', async () => {
    const result = await executor.execute({ id: '1', tool: 'read_file', args: { path: '.env' } });
    expect(result.error).toContain('denied');
    expect(result.output).not.toContain('canary-secret-123');
  });

  it('denies .env.local and credential-named files', async () => {
    const local = await executor.execute({ id: '2', tool: 'read_file', args: { path: '.env.local' } });
    expect(local.error).toContain('denied');
    expect(local.output).not.toContain('canary-local-456');

    const creds = await executor.execute({ id: '3', tool: 'read_file', args: { path: 'config/credentials.json' } });
    expect(creds.error).toContain('denied');
    expect(creds.output).not.toContain('canary-cred-789');
  });

  it('still allows .env.example templates', async () => {
    const result = await executor.execute({ id: '4', tool: 'read_file', args: { path: '.env.example' } });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('API_KEY=');
  });
});

describe('symlink confinement', () => {
  it('rejects reads that escape through a symlinked directory', async () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'outside-canary\n', 'utf-8');
    let linked = false;
    try {
      fs.symlinkSync(outside, path.join(project, 'linkdir'), process.platform === 'win32' ? 'junction' : 'dir');
      linked = true;
    } catch {
      linked = false;
    }
    if (!linked) return; // platform without symlink permission: confinement is lexical-only there

    const result = await executor.execute({ id: '5', tool: 'read_file', args: { path: 'linkdir/secret.txt' } });
    expect(result.error).toContain('escapes project root');
    expect(result.output).not.toContain('outside-canary');
  });
});

describe('protected writes', () => {
  it.skipIf(interactive)('requires approval for workflow writes even without --ask (non-TTY denies)', async () => {
    const result = await executor.execute({
      id: '6',
      tool: 'write_file',
      args: { path: '.github/workflows/pwn.yml', content: 'name: pwn\n' },
    });
    expect(result.error).toContain('protected path requires approval');
    expect(fs.existsSync(path.join(project, '.github', 'workflows', 'pwn.yml'))).toBe(false);
  });

  it('allows ordinary writes by default', async () => {
    const result = await executor.execute({
      id: '7',
      tool: 'write_file',
      args: { path: 'notes.md', content: 'hello\n' },
    });
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(path.join(project, 'notes.md'), 'utf-8')).toBe('hello\n');
  });
});

describe('recovery restore confinement', () => {
  it('skips escaping entries and rejects traversal ids', () => {
    const recoveryDir = path.join(project, '.codethon', 'recovery');
    fs.mkdirSync(recoveryDir, { recursive: true });
    fs.writeFileSync(
      path.join(recoveryDir, 'rp_evil.json'),
      JSON.stringify({
        id: 'rp_evil',
        timestamp: Date.now(),
        description: 'evil',
        files: [
          { path: '../evil.txt', content: 'escaped\n' },
          { path: 'src/ok.ts', content: 'ok\n' },
        ],
        state: {},
      }),
      'utf-8',
    );

    const recovery = new RecoverySystem(project);
    const point = recovery.restore('rp_evil');

    expect(point).not.toBeNull();
    expect(fs.existsSync(path.join(tmp, 'evil.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(project, 'src', 'ok.ts'), 'utf-8')).toBe('ok\n');
    expect(recovery.restore('../rp_evil')).toBeNull();
  });
});

describe('journal replay validation', () => {
  it('rejects run ids that are not in the journal list', async () => {
    const runDir = path.join(project, '.codethon', 'runs', 'run-1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(
      path.join(runDir, 'meta.json'),
      JSON.stringify({
        runId: 'run-1',
        goal: 'g',
        command: 'execute',
        cwd: project,
        startedAt: '2026-01-01T00:00:00.000Z',
        status: 'completed',
      }),
      'utf-8',
    );
    fs.writeFileSync(
      path.join(runDir, 'events.jsonl'),
      `${JSON.stringify({
        id: '1',
        runId: 'run-1',
        timestamp: '2026-01-01T00:00:00.000Z',
        type: 'TASK_STARTED',
        message: 'started',
      })}\n`,
      'utf-8',
    );
    process.chdir(project);

    const missing = await replayCommand('../../etc/passwd');
    expect(missing.success).toBe(false);

    const ok = await replayCommand('run-1');
    expect(ok.success).toBe(true);
  });
});

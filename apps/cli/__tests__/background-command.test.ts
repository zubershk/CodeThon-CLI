import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ToolExecutor, getToolRegistration } from '../src/cil/tools';

/**
 * Background run_command (#196): launch returns immediately with a
 * commandId; command_status polls output tail / cancels; completion
 * callback fires exactly once. workdir must stay inside the project.
 */

let tmp: string;
let project: string;
const launchedIds: string[] = [];

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-bg-cmd-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(project, 'sleep.mjs'), 'setTimeout(() => {}, 30000);\n');
  fs.writeFileSync(path.join(project, 'hello.mjs'), "console.log('hello-bg');\n");
  fs.writeFileSync(path.join(project, 'fail.mjs'), "console.log('boom'); process.exit(3);\n");
  fs.writeFileSync(path.join(project, 'sub', 'where.mjs'), 'console.log(process.cwd());\n');
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

afterEach(async () => {
  // Best-effort cleanup of any still-running background commands.
  const ex = activeExecutor;
  if (ex) {
    for (const id of launchedIds.splice(0)) {
      try {
        await ex.execute({ id: 'cleanup', tool: 'command_status', args: { commandId: id, cancel: true } });
      } catch {
        /* ignore */
      }
    }
  }
});

let activeExecutor: ToolExecutor | null = null;

function executor(onDone?: (info: any) => void): ToolExecutor {
  const ex = new ToolExecutor(
    project,
    false,
    false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    onDone,
  );
  activeExecutor = ex;
  return ex;
}

async function launch(ex: ToolExecutor, args: Record<string, unknown>): Promise<any> {
  const result = await ex.execute({ id: 'launch', tool: 'run_command', args });
  expect(result.error, result.output).toBeUndefined();
  const parsed = JSON.parse(result.output);
  launchedIds.push(parsed.commandId);
  return parsed;
}

async function pollStatus(ex: ToolExecutor, commandId: string): Promise<any> {
  const result = await ex.execute({ id: 'poll', tool: 'command_status', args: { commandId } });
  return JSON.parse(result.output);
}

describe('background run_command (#196)', () => {
  it('registers command_status as an execute tool', () => {
    const reg = getToolRegistration('command_status');
    expect(reg).toBeDefined();
    expect(reg!.permission).toBe('execute');
    expect(reg!.parallelSafe).toBe(true);
  });

  it('background launch returns immediately with a running handle', async () => {
    const ex = executor();
    const started = Date.now();
    const launched = await launch(ex, { command: 'node sleep.mjs', background: true });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(launched.background).toBe(true);
    expect(typeof launched.commandId).toBe('string');
    expect(launched.status).toBe('running');
    const status = await pollStatus(ex, launched.commandId);
    expect(status.status).toBe('running');
  }, 30_000);

  it('completed background command reports exit code and output tail', async () => {
    const ex = executor();
    const launched = await launch(ex, { command: 'node hello.mjs', background: true });
    await vi.waitFor(
      async () => {
        expect((await pollStatus(ex, launched.commandId)).status).toBe('completed');
      },
      { timeout: 10_000, interval: 100 },
    );
    const done = await pollStatus(ex, launched.commandId);
    expect(done.exitCode).toBe(0);
    expect(done.stdoutTail).toContain('hello-bg');
  }, 30_000);

  it('non-zero exit is reported as failed with its code', async () => {
    const ex = executor();
    const launched = await launch(ex, { command: 'node fail.mjs', background: true });
    await vi.waitFor(
      async () => {
        expect((await pollStatus(ex, launched.commandId)).status).toBe('failed');
      },
      { timeout: 10_000, interval: 100 },
    );
    const done = await pollStatus(ex, launched.commandId);
    expect(done.exitCode).toBe(3);
    expect(done.stdoutTail).toContain('boom');
  }, 30_000);

  it('cancel stops only the named command', async () => {
    const ex = executor();
    const launched = await launch(ex, { command: 'node sleep.mjs', background: true });
    const cancelResult = await ex.execute({
      id: 'cancel',
      tool: 'command_status',
      args: { commandId: launched.commandId, cancel: true },
    });
    const cancelParsed = JSON.parse(cancelResult.output);
    expect(cancelParsed.cancelRequested).toBe(true);
    await vi.waitFor(
      async () => {
        expect((await pollStatus(ex, launched.commandId)).status).not.toBe('running');
      },
      { timeout: 10_000, interval: 100 },
    );
  }, 30_000);

  it('lists all commands when no id is given; unknown id is structured', async () => {
    const ex = executor();
    const a = await launch(ex, { command: 'node hello.mjs', background: true });
    await launch(ex, { command: 'node hello.mjs', background: true });
    const list = JSON.parse((await ex.execute({ id: 'list', tool: 'command_status', args: {} })).output);
    expect(Array.isArray(list.commands)).toBe(true);
    expect(list.commands.length).toBeGreaterThanOrEqual(2);
    expect(list.commands.some((c: any) => c.commandId === a.commandId)).toBe(true);

    const unknown = await pollStatus(ex, 'cmd-nope');
    expect(unknown.status).toBe('unknown');
    expect(unknown.error).toBeDefined();
  }, 30_000);

  it('completion callback fires exactly once', async () => {
    const infos: any[] = [];
    const ex = executor((info) => infos.push(info));
    const launched = await launch(ex, { command: 'node hello.mjs', background: true });
    await vi.waitFor(() => expect(infos).toHaveLength(1), { timeout: 10_000, interval: 100 });
    expect(infos[0].commandId).toBe(launched.commandId);
    expect(infos[0].status).toBe('completed');
    expect(infos[0].exitCode).toBe(0);
  }, 30_000);

  it('background launch still enforces command policy', async () => {
    const ex = executor();
    const disallowed = await ex.execute({
      id: 'p1',
      tool: 'run_command',
      args: { command: 'rm -rf out', background: true },
    });
    expect(disallowed.error).toContain('not allowed');

    const blocked = await ex.execute({
      id: 'p2',
      tool: 'run_command',
      args: { command: 'node hello.mjs; echo hi', background: true },
    });
    expect(blocked.error).toContain('blocked');
  });

  it('workdir runs inside a subdirectory and rejects escapes', async () => {
    const ex = executor();
    const inside = await ex.execute({
      id: 'w1',
      tool: 'run_command',
      args: { command: 'node where.mjs', workdir: 'sub' },
    });
    expect(inside.error).toBeUndefined();
    expect(inside.output.replace(/\\/g, '/')).toContain('/sub');

    const escapeResult = await ex.execute({
      id: 'w2',
      tool: 'run_command',
      args: { command: 'node where.mjs', workdir: '../outside' },
    });
    expect(escapeResult.error).toContain('inside the project');
  }, 30_000);
});

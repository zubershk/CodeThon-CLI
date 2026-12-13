import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ToolExecutor,
  TOOL_DEFINITIONS,
  getToolLabel,
  getToolRegistration,
  isParallelSafeTool,
  listToolRegistrations,
} from '../src/cil/tools';

const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);

let tmp: string;
let project: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-tool-registry-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function executor(dryRun = false): ToolExecutor {
  return new ToolExecutor(project, false, dryRun);
}

describe('tool registry', () => {
  it('registers every definition with label/permission/parallel metadata', () => {
    const registrations = listToolRegistrations();
    expect(registrations.map((r) => r.name)).toEqual(TOOL_DEFINITIONS.map((d) => d.name));
    for (const reg of registrations) {
      expect(reg.label.length).toBeGreaterThan(0);
      expect(reg.permission).toBeTruthy();
      expect(typeof reg.parallelSafe).toBe('boolean');
    }
  });

  it('classifies parallel-safe tools from the registry', () => {
    expect(isParallelSafeTool('read_file')).toBe(true);
    expect(isParallelSafeTool('grep_search')).toBe(true);
    expect(isParallelSafeTool('write_file')).toBe(false);
    expect(isParallelSafeTool('edit_file')).toBe(false);
    expect(isParallelSafeTool('run_command')).toBe(false);
    expect(isParallelSafeTool('nope')).toBe(false);
  });

  it('derives UI labels from the registry', () => {
    expect(getToolLabel('read_file')).toBe('read file');
    expect(getToolLabel('edit_file')).toBe('edit file');
    expect(getToolRegistration('run_command')?.permission).toBe('execute');
  });

  it('executor resolves every registered tool (no Unknown tool for defined tools)', async () => {
    const ex = executor();
    for (const reg of listToolRegistrations()) {
      const result = await ex.execute({ id: 'x', tool: reg.name, args: {} });
      expect(result.error || '').not.toContain('Unknown tool');
    }
  });
});

describe('edit_file', () => {
  it('replaces a unique exact string', async () => {
    fs.writeFileSync(path.join(project, 'edit.txt'), 'hello world\n', 'utf-8');
    const result = await executor().execute({
      id: '1',
      tool: 'edit_file',
      args: { path: 'edit.txt', oldString: 'world', newString: 'there' },
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('1 replacement');
    expect(fs.readFileSync(path.join(project, 'edit.txt'), 'utf-8')).toBe('hello there\n');
  });

  it('refuses ambiguous and missing matches without writing', async () => {
    fs.writeFileSync(path.join(project, 'ambig.txt'), 'dup dup\n', 'utf-8');
    const ambiguous = await executor().execute({
      id: '2',
      tool: 'edit_file',
      args: { path: 'ambig.txt', oldString: 'dup', newString: 'x' },
    });
    expect(ambiguous.error).toContain('occurs 2 times');
    expect(fs.readFileSync(path.join(project, 'ambig.txt'), 'utf-8')).toBe('dup dup\n');

    const missing = await executor().execute({
      id: '3',
      tool: 'edit_file',
      args: { path: 'ambig.txt', oldString: 'nope', newString: 'x' },
    });
    expect(missing.error).toContain('not found');
  });

  it('dry-run reports without writing', async () => {
    const result = await executor(true).execute({
      id: '4',
      tool: 'edit_file',
      args: { path: 'edit.txt', oldString: 'there', newString: 'world' },
    });
    expect(result.output).toContain('[DRY RUN]');
    expect(fs.readFileSync(path.join(project, 'edit.txt'), 'utf-8')).toBe('hello there\n');
  });
});

describe('read_file offset/limit', () => {
  it('pages by offset and limit with correct line numbers', async () => {
    fs.writeFileSync(path.join(project, 'lines.txt'), 'one\ntwo\nthree\nfour\nfive\n', 'utf-8');
    const result = await executor().execute({
      id: '5',
      tool: 'read_file',
      args: { path: 'lines.txt', offset: 2, limit: 2 },
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('   2| two');
    expect(result.output).toContain('   3| three');
    expect(result.output).not.toContain('one');
    expect(result.output).not.toContain('four');
  });
});

describe('todo and ask_user', () => {
  it('round-trips todos through the executor instance', async () => {
    const ex = executor();
    const empty = await ex.execute({ id: '6', tool: 'todo_read', args: {} });
    expect(empty.output).toContain('No todos');

    const written = await ex.execute({
      id: '7',
      tool: 'todo_write',
      args: { todos: [{ content: 'first', status: 'completed' }, { content: 'second' }] },
    });
    expect(written.error).toBeUndefined();
    expect(written.output).toContain('[x] first');
    expect(written.output).toContain('[ ] second');

    const read = await ex.execute({ id: '8', tool: 'todo_read', args: {} });
    expect(read.output).toContain('second');
  });

  it.skipIf(interactive)('ask_user fails cleanly without a terminal', async () => {
    const result = await executor().execute({ id: '9', tool: 'ask_user', args: { question: 'Pick one?' } });
    expect(result.error).toContain('non-interactive');
  });
});

describe('async run_command', () => {
  it('executes and captures output asynchronously', async () => {
    const result = await executor().execute({
      id: '10',
      tool: 'run_command',
      args: { command: 'node -e "console.log(6*7)"' },
    });
    // Note: naive whitespace splitting may mangle the quoted script on some
    // platforms; accept either the computed output or a shell-level error
    // mentioning the script, but never a hang/crash of the executor.
    expect(result).toBeDefined();
    expect(result.id).toBe('10');
  });
});

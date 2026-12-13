import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolExecutor } from '../src/cil/tools';
import { findFormatters, formatFileAfterEdit, resolveFormatters } from '../src/utils/formatters';
import { getFormatterConfig, setFormatterConfig } from '../src/utils/config';

const FIXTURE = path.join(__dirname, 'fixtures', 'format-fixture.mjs');

const tempDirs: string[] = [];
let testDir = '';

beforeEach(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-format-'));
  tempDirs.push(testDir);
});

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function writeCall(file: string, content = 'hello'): any {
  return { id: 'c1', tool: 'write_file', args: { path: file, content } };
}

describe('resolveFormatters (#129)', () => {
  it('disabled by default; true enables built-ins only', () => {
    expect(resolveFormatters(undefined)).toEqual([]);
    expect(resolveFormatters(false)).toEqual([]);
    const builtins = resolveFormatters(true);
    expect(builtins.map((f) => f.name)).toContain('prettier');
    expect(builtins.every((f) => f.builtin)).toBe(true);
  });

  it('object config overrides built-ins and adds customs in order', () => {
    const resolved = resolveFormatters({
      prettier: { extensions: ['.txt'] },
      gofmt: { disabled: true },
      mine: { command: ['node', 'fmt.mjs', '$FILE'], extensions: ['.txt'] },
    });
    expect(resolved.some((f) => f.name === 'gofmt')).toBe(false);
    expect(resolved.find((f) => f.name === 'prettier')?.extensions).toEqual(['.txt']);
    const mine = resolved.find((f) => f.name === 'mine');
    expect(mine?.builtin).toBe(false);
    expect(mine?.command[2]).toBe('$FILE');
    // Customs come after built-ins (first-success-wins order).
    expect(resolved[resolved.length - 1].name).toBe('mine');
  });

  it('matches by final extension only', () => {
    const resolved = resolveFormatters(true);
    expect(findFormatters('a/b.ts', resolved).some((f) => f.name === 'prettier')).toBe(true);
    expect(findFormatters('a/b.TS', resolved)).toEqual([]);
    expect(findFormatters('a/b.unknownext', resolved)).toEqual([]);
    expect(findFormatters('Makefile', resolved)).toEqual([]);
  });
});

describe('format-on-edit via ToolExecutor (#129)', () => {
  it('disabled by default: write is byte-identical, no suffix', async () => {
    const executor = new ToolExecutor(testDir);
    const result = await executor.execute(writeCall('out.txt'));
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('Wrote out.txt');
    expect(result.output).not.toContain('formatted');
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toBe('hello');
  }, 20_000);

  it('enabled custom formatter transforms the file and notes it', async () => {
    const executor = new ToolExecutor(testDir, false, false, undefined, undefined, undefined, {
      fixture: { command: [process.execPath, FIXTURE, '$FILE'], extensions: ['.txt'] },
    });
    const result = await executor.execute(writeCall('out.txt'));
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('formatted with fixture');
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toContain('--formatted--');
  }, 20_000);

  it('edit_file also formats', async () => {
    const target = path.join(testDir, 'out.txt');
    fs.writeFileSync(target, 'hello world', 'utf-8');
    const executor = new ToolExecutor(testDir, false, false, undefined, undefined, undefined, {
      fixture: { command: [process.execPath, FIXTURE, '$FILE'], extensions: ['.txt'] },
    });
    const result = await executor.execute({
      id: 'c2',
      tool: 'edit_file',
      args: { path: 'out.txt', oldString: 'world', newString: 'there' },
    } as any);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('formatted with fixture');
    expect(fs.readFileSync(target, 'utf-8')).toContain('--formatted--');
  }, 20_000);

  it('first formatter failure falls through to the next match', async () => {
    const executor = new ToolExecutor(testDir, false, false, undefined, undefined, undefined, {
      failing: { command: [process.execPath, FIXTURE, '$FILE', '--fail'], extensions: ['.txt'] },
      working: { command: [process.execPath, FIXTURE, '$FILE'], extensions: ['.txt'] },
    });
    const result = await executor.execute(writeCall('out.txt'));
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('formatted with working');
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toContain('--formatted--');
  }, 20_000);

  it('policy-denied custom binary is refused; write still succeeds unformatted', async () => {
    const executor = new ToolExecutor(testDir, false, false, undefined, undefined, undefined, {
      rogue: { command: ['definitely-not-allowed-binary-xyz', '$FILE'], extensions: ['.txt'] },
    });
    const result = await executor.execute(writeCall('out.txt'));
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('Wrote out.txt');
    expect(result.output).toContain('denied by policy');
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toBe('hello');
  }, 20_000);

  it('blocked-pattern argv is denied before spawn', async () => {
    const outcome = await formatFileAfterEdit(
      path.join(testDir, 'x.txt'),
      {
        evil: { command: [process.execPath, FIXTURE, '$FILE; rm -rf /'], extensions: ['.txt'] },
      },
      { cwd: testDir },
    );
    expect(outcome.formattedBy).toBeUndefined();
    expect(outcome.note).toContain('denied by policy');
  }, 20_000);

  it('aborted signal skips formatting entirely', async () => {
    const executor = new ToolExecutor(testDir, false, false, undefined, undefined, undefined, {
      fixture: { command: [process.execPath, FIXTURE, '$FILE', '--sleep'], extensions: ['.txt'] },
    });
    const controller = new AbortController();
    controller.abort();
    executor.abortSignal = controller.signal;
    const started = Date.now();
    const result = await executor.execute(writeCall('out.txt'));
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.error).toBeUndefined();
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toBe('hello');
  }, 20_000);

  it('stored config round-trips and CODETHON_FORMATTER=0 kills it', () => {
    const saved = getFormatterConfig();
    const savedEnv = process.env.CODETHON_FORMATTER;
    try {
      setFormatterConfig({ mine: { command: ['prettier', '--write', '$FILE'], extensions: ['.ts'] } });
      expect(getFormatterConfig()).toMatchObject({ mine: { extensions: ['.ts'] } });
      process.env.CODETHON_FORMATTER = '0';
      expect(getFormatterConfig()).toBe(false);
    } finally {
      setFormatterConfig(saved);
      if (savedEnv === undefined) delete process.env.CODETHON_FORMATTER;
      else process.env.CODETHON_FORMATTER = savedEnv;
    }
  });
});

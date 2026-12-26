import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ToolExecutor, getToolRegistration, toProviderToolDefinitions } from '../src/cil/tools';
import {
  findDefaultTscCheck,
  parseDiagnosticLines,
  parseDiagnosticsOutput,
  parseTscOutput,
  resolveUserChecks,
  runDiagnostics,
} from '../src/utils/diagnostics';

const FIXTURE = path.join(__dirname, 'fixtures', 'diagnostics-fixture.mjs');

const tempDirs: string[] = [];
let testDir = '';

beforeEach(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-diagnostics-'));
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

function tscCheck(extra: Record<string, unknown> = {}) {
  return {
    name: 'fixture',
    command: [process.execPath, FIXTURE, '$FILE'],
    extensions: ['.txt'],
    parser: 'tsc',
    ...extra,
  };
}

describe('parsers (#169)', () => {
  it('maps tsc positioned lines to structured issues; skips position-less lines', () => {
    const issues = parseTscOutput(
      [
        "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/a.ts(7,1): warning TS6133: 'x' is declared but its value is never read.",
        'error TS9999: position-less noise',
        'not a diagnostic',
      ].join('\n'),
      'tsc',
    );
    expect(issues).toEqual([
      {
        file: 'src/a.ts',
        line: 3,
        column: 5,
        severity: 'error',
        message: "TS2322: Type 'string' is not assignable to type 'number'.",
        source: 'tsc',
      },
      {
        file: 'src/a.ts',
        line: 7,
        column: 1,
        severity: 'warning',
        message: "TS6133: 'x' is declared but its value is never read.",
        source: 'tsc',
      },
    ]);
  });

  it('maps generic path:line:col and path:line diagnostics', () => {
    const issues = parseDiagnosticLines(
      ['src/b.ts:10:2: error: second problem', 'src/b.ts:12: warning: line only', 'banner'].join('\n'),
      'mine',
    );
    expect(issues).toEqual([
      { file: 'src/b.ts', line: 10, column: 2, severity: 'error', message: 'second problem', source: 'mine' },
      { file: 'src/b.ts', line: 12, severity: 'warning', message: 'line only', source: 'mine' },
    ]);
  });

  it('unknown parsers recognize nothing; empty output is recognized-clean', () => {
    expect(parseDiagnosticsOutput('anything', 'nope-parser', 'x')).toEqual({ issues: [], recognized: false });
    expect(parseDiagnosticsOutput('  \n', 'tsc', 'x')).toEqual({ issues: [], recognized: true });
    expect(parseDiagnosticsOutput('banner only', 'tsc', 'x').recognized).toBe(false);
  });
});

describe('config resolution (#169)', () => {
  it('validates checks, normalizes extensions, filters environment', () => {
    const warns: string[] = [];
    const checks = resolveUserChecks(
      {
        checks: [
          { command: ['node', 'check.mjs', '$FILE'], extensions: ['ts', '.TXT', 'ts'], environment: { A: '1', B: 2 } },
          { command: 'not-an-array' },
          'nonsense',
          { name: 'ok', command: ['prettier', '--check', '$FILE'] },
        ],
      },
      (m) => warns.push(m),
    );
    expect(checks).toHaveLength(2);
    expect(checks[0].name).toBe('node');
    expect(checks[0].extensions).toEqual(['.ts', '.txt']);
    expect(checks[0].environment).toEqual({ A: '1' });
    expect(checks[0].parser).toBe('lines');
    expect(checks[0].builtin).toBe(false);
    expect(checks[1].name).toBe('ok');
    expect(warns.some((w) => w.includes('command must be a non-empty argv'))).toBe(true);
  });

  it('finds the default tsc check from a tsconfig + local typescript', () => {
    const proj = path.join(testDir, 'proj');
    const tscBin = path.join(proj, 'node_modules', 'typescript', 'bin', 'tsc');
    fs.mkdirSync(path.dirname(tscBin), { recursive: true });
    fs.writeFileSync(tscBin, '#!/usr/bin/env node\n');
    fs.writeFileSync(path.join(proj, 'tsconfig.json'), '{}');

    const found = findDefaultTscCheck(path.join(proj, 'src'));
    expect(found?.name).toBe('tsc');
    expect(found?.parser).toBe('tsc');
    expect(found?.command[0]).toBe(process.execPath);
    expect(found?.command[1]).toBe(tscBin);
    expect(found?.command.slice(2)).toEqual(['--noEmit', '-p', proj]);
    expect(found?.extensions).toContain('.tsx');
  });

  it('no tsconfig anywhere above means no default check', () => {
    expect(findDefaultTscCheck(testDir)).toBeUndefined();
  });
});

describe('runDiagnostics (#169)', () => {
  it('not configured: structured guidance, no invented error', async () => {
    const result = await runDiagnostics({ cwd: testDir, config: {} });
    expect(result.configured).toBe(false);
    expect(result.checksRun).toEqual([]);
    expect(result.issues).toEqual([]);
    expect(result.notes.join(' ')).toContain('not configured');
  }, 20_000);

  it('tsc fixture maps to structured issues through the runner', async () => {
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.txt'),
      config: { checks: [tscCheck()] },
    });
    expect(result.configured).toBe(true);
    expect(result.checksRun).toEqual(['fixture']);
    expect(result.issues).toHaveLength(2);
    expect(result.issues[0]).toMatchObject({ line: 3, column: 5, severity: 'error', source: 'fixture' });
    expect(result.issues[0].file.endsWith('a.txt')).toBe(true);
    expect(result.issues[0].message).toContain('TS2322');
    expect(result.issues[1].severity).toBe('warning');
  }, 20_000);

  it('lines parser fixture maps generic diagnostics', async () => {
    const check = {
      name: 'lines-fix',
      command: [process.execPath, FIXTURE, '$FILE', '--lines'],
      extensions: ['.txt'],
      parser: 'lines',
    };
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.txt'),
      config: { checks: [check] },
    });
    expect(result.issues).toHaveLength(2);
    expect(result.issues[0]).toMatchObject({ line: 10, column: 2, severity: 'error' });
    expect(result.issues[1]).toMatchObject({ line: 12, severity: 'warning' });
    expect(result.issues[1].column).toBeUndefined();
  }, 20_000);

  it('unknown parser degrades to raw tail, never fabricated issues', async () => {
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.txt'),
      config: { checks: [tscCheck({ parser: 'no-such-parser' })] },
    });
    expect(result.issues).toEqual([]);
    expect(result.rawTail).toContain('somebanner');
    expect(result.notes.join(' ')).toContain('not recognized');
  }, 20_000);

  it('policy-denied binary is refused before spawn', async () => {
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.txt'),
      config: {
        checks: [{ name: 'rogue', command: ['definitely-not-allowed-binary-xyz', '$FILE'], extensions: ['.txt'] }],
      },
    });
    expect(result.configured).toBe(true);
    expect(result.checksRun).toEqual([]);
    expect(result.notes.join(' ')).toContain('denied by policy');
  }, 20_000);

  it('blocked-pattern argv is denied before spawn', async () => {
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.txt'),
      config: { checks: [tscCheck({ command: [process.execPath, FIXTURE, '$FILE; rm -rf /'] })] },
    });
    expect(result.checksRun).toEqual([]);
    expect(result.notes.join(' ')).toContain('denied by policy');
  }, 20_000);

  it('timeout kills the checker and reports a note', async () => {
    const started = Date.now();
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.txt'),
      config: { checks: [tscCheck({ command: [process.execPath, FIXTURE, '$FILE', '--sleep'], timeoutMs: 1000 })] },
    });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.checksRun).toEqual([]);
    expect(result.notes.join(' ')).toContain('timed out');
  }, 30_000);

  it('pre-aborted signal spawns nothing', async () => {
    const controller = new AbortController();
    controller.abort();
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.txt'),
      config: { checks: [tscCheck()] },
      signal: controller.signal,
    });
    expect(result.checksRun).toEqual([]);
    expect(result.issues).toEqual([]);
    expect(result.notes.join(' ')).toContain('cancelled');
  }, 20_000);

  it('extension filter: configured but no check matches the file', async () => {
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.md'),
      config: { checks: [tscCheck()] },
    });
    expect(result.configured).toBe(true);
    expect(result.checksRun).toEqual([]);
    expect(result.notes.join(' ')).toContain('no diagnostics checks match');
  }, 20_000);

  it('maxIssues caps the report and marks truncation', async () => {
    const result = await runDiagnostics({
      cwd: testDir,
      filePath: path.join(testDir, 'a.txt'),
      config: { maxIssues: 1, checks: [tscCheck()] },
    });
    expect(result.issues).toHaveLength(1);
    expect(result.truncated).toBe(true);
  }, 20_000);
});

describe('diagnostics tool via ToolExecutor (#169)', () => {
  function executorWith(diagnosticsConfig?: unknown): ToolExecutor {
    return new ToolExecutor(testDir, false, false, undefined, undefined, undefined, undefined, diagnosticsConfig);
  }

  it('is registered as an execute-permission tool with no required params', () => {
    const reg = getToolRegistration('diagnostics');
    expect(reg?.permission).toBe('execute');
    expect(reg?.label).toBe('diagnostics');
    const def = toProviderToolDefinitions().find((d) => d.name === 'diagnostics');
    expect(def).toBeDefined();
    expect(def?.parameters.required).toEqual([]);
  });

  it('not configured -> configured:false JSON and no tool error', async () => {
    const executor = executorWith({ checks: [] });
    // Empty user checks still allows the default-tsc fallback to kick
    // in, but this temp project has no tsconfig, so: not configured.
    const result = await executor.execute({ id: 'd1', tool: 'diagnostics', args: {} } as any);
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    expect(parsed.configured).toBe(false);
    expect(parsed.issues).toEqual([]);
    expect(parsed.notes.join(' ')).toContain('not configured');
  }, 20_000);

  it('returns structured issues as JSON', async () => {
    fs.writeFileSync(path.join(testDir, 'a.txt'), 'hello');
    const executor = executorWith({ checks: [tscCheck()] });
    const result = await executor.execute({ id: 'd2', tool: 'diagnostics', args: { path: 'a.txt' } } as any);
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    expect(parsed.configured).toBe(true);
    expect(parsed.checksRun).toEqual(['fixture']);
    expect(parsed.issues).toHaveLength(2);
  }, 20_000);

  it('missing path argument file is a tool error', async () => {
    const executor = executorWith({ checks: [tscCheck()] });
    const result = await executor.execute({ id: 'd3', tool: 'diagnostics', args: { path: 'nope.txt' } } as any);
    expect(result.error).toContain('File not found');
  }, 20_000);

  it('auto-run stays off when no checks are configured (implicit tsc is opt-in)', async () => {
    const executor = executorWith({});
    const result = await executor.execute({
      id: 'd4',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'hello' },
    } as any);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('Wrote a.txt');
    expect(result.output).not.toContain('diagnostics');
  }, 20_000);

  it('auto-run defaults on when checks are explicitly configured (no auto flag)', async () => {
    const executor = executorWith({ checks: [tscCheck()] });
    const result = await executor.execute({
      id: 'd4b',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'hello' },
    } as any);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('diagnostics: 2 issue(s)');
  }, 20_000);

  it('auto-run on: issue count + first issue appended to the write result', async () => {
    const executor = executorWith({ auto: true, checks: [tscCheck()] });
    const result = await executor.execute({
      id: 'd5',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'hello' },
    } as any);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('diagnostics: 2 issue(s)');
    expect(result.output).toContain('error: TS2322');
  }, 20_000);

  it('auto-run on + clean checker: clean note appended', async () => {
    const executor = executorWith({
      auto: true,
      checks: [tscCheck({ command: [process.execPath, FIXTURE, '$FILE', '--clean'] })],
    });
    const result = await executor.execute({
      id: 'd6',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'hello' },
    } as any);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('diagnostics: clean');
  }, 20_000);

  it('auto-run on + checker failure: write still succeeds with a diagnostics note', async () => {
    const executor = executorWith({
      auto: true,
      checks: [{ name: 'rogue', command: ['definitely-not-allowed-binary-xyz', '$FILE'], extensions: ['.txt'] }],
    });
    const result = await executor.execute({
      id: 'd7',
      tool: 'write_file',
      args: { path: 'a.txt', content: 'hello' },
    } as any);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('Wrote a.txt');
    expect(result.output).toContain('(diagnostics:');
    expect(result.output).toContain('denied by policy');
    expect(fs.readFileSync(path.join(testDir, 'a.txt'), 'utf-8')).toBe('hello');
  }, 20_000);

  it('edit_file also gets the auto-run suffix', async () => {
    fs.writeFileSync(path.join(testDir, 'a.txt'), 'hello world', 'utf-8');
    const executor = executorWith({ auto: true, checks: [tscCheck()] });
    const result = await executor.execute({
      id: 'd8',
      tool: 'edit_file',
      args: { path: 'a.txt', oldString: 'world', newString: 'there' },
    } as any);
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('diagnostics: 2 issue(s)');
  }, 20_000);
});

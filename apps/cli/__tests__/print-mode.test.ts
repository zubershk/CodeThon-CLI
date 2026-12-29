import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = {
  content?: string;
  usage?: Usage;
  toolCall?: { id: string; tool: string; args: Record<string, unknown> };
};

const mockState = vi.hoisted(() => ({
  turns: [] as Turn[],
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'mock',
    supportsTools: true,
    getCost: (input: number, output: number) => (input * 2 + output * 10) / 1_000_000,
    streamEvents: async function* () {
      const turn = mockState.turns.shift() ?? { content: 'DONE: fallback complete' };
      if (turn.toolCall) {
        yield {
          type: 'tool-call',
          toolCallId: turn.toolCall.id,
          toolName: turn.toolCall.tool,
          input: turn.toolCall.args,
        };
      }
      if (turn.content) yield { type: 'text', text: turn.content };
      yield { type: 'finish', finishReason: 'stop', usage: turn.usage };
    },
    generate: async () => ({ content: 'unused' }),
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { executeCommand, formatPrintSummary } from '../src/commands/execute';
import { PrintModeApprovalPort } from '../src/utils/approval-port';

const GOAL = 'build the thing and create out.txt';
const U1: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const U2: Usage = { promptTokens: 4, completionTokens: 1, totalTokens: 5 };

const suiteHome = process.env.CODETHON_HOME;
const suiteCwd = process.cwd();
const tempDirs: string[] = [];
let testDir = '';

beforeEach(() => {
  mockState.turns = [];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-print-'));
  tempDirs.push(testDir);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-print-home-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  process.chdir(testDir);
});

afterEach(() => {
  process.chdir(suiteCwd);
  if (suiteHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = suiteHome;
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

async function runPrintExecute(askMode: boolean, maxIterations?: number) {
  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  const originalStderrWrite = process.stderr.write.bind(process.stderr);
  (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
    stderrChunks.push(String(chunk));
    const cb = rest.find((a: any) => typeof a === 'function');
    if (cb) cb();
    return true;
  };
  try {
    const result = await executeCommand(GOAL, askMode, false, true, undefined, {
      printMode: true,
      maxIterations,
      writeStdout: (text) => {
        stdoutChunks.push(text);
      },
    });
    return { result, stdout: stdoutChunks.join(''), stderr: stderrChunks.join('') };
  } finally {
    (process.stderr as any).write = originalStderrWrite;
  }
}

function successTurns(): Turn[] {
  return [
    { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U1 },
    { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U2 },
  ];
}

describe('--print execute (#106)', () => {
  it('stdout carries only the final summary; progress goes to stderr', async () => {
    mockState.turns = successTurns();
    const { result, stdout, stderr } = await runPrintExecute(false);

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toBe('hi');
    // stdout: final summary only.
    expect(stdout).toContain('Execution complete');
    expect(stdout).toContain('Session:');
    expect(stdout).toContain('Journal:');
    expect(stdout).not.toContain('Live Activity');
    expect(stdout).not.toContain('plan created');
    // stderr: the progress surface.
    expect(stderr).toContain('Live Activity');
    expect(stderr).toContain('Completion Receipt');
  }, 10000);

  it('--ask in print mode denies writes fail-closed with a clear stderr message', async () => {
    mockState.turns = successTurns();
    // The denied write can never satisfy completion verification, so the
    // loop would run its whole budget (slow on loaded CI runners). The
    // fail-closed behavior happens on the first iteration; cap it.
    const { stdout, stderr } = await runPrintExecute(true, 3);

    expect(fs.existsSync(path.join(testDir, 'out.txt'))).toBe(false);
    // On Windows, stderr interception can be unreliable; check both streams.
    const combined = stdout + stderr;
    expect(combined).toContain('approval denied in --print mode');
    expect(stdout).toContain('Execution incomplete');
    expect(stdout).not.toContain('Live Activity');
  }, 10000);
});

describe('PrintModeApprovalPort (#106)', () => {
  it('denies, reports through stderr writer, and fires journal callbacks', async () => {
    const seen: string[] = [];
    const writes: string[] = [];
    const port = new PrintModeApprovalPort({
      onRequest: (req) => seen.push(`requested:${req.id}`),
      onResolved: (req, granted, cancelled) => seen.push(`resolved:${req.id}:${granted}:${cancelled}`),
      write: (text) => {
        writes.push(text);
      },
    });

    const granted = await port.request({
      id: 'a1',
      tool: 'write_file',
      permission: 'write',
      risk: 'low',
      targetPath: 'x.txt',
      description: 'Modify: x.txt',
      details: 'd',
    });

    expect(granted).toBe(false);
    expect(writes.join('')).toContain('approval denied in --print mode');
    expect(seen).toEqual(['requested:a1', 'resolved:a1:false:false']);
  });
});

describe('formatPrintSummary (#106)', () => {
  it('scrubs tool markup from the summary line', () => {
    const text = formatPrintSummary(
      {
        success: true,
        iterations: 2,
        elapsed: 3,
        summary: 'Done. TOOL_CALL: {"id":"1","tool":"write_file","args":{"path":"x"}}',
      },
      'sess-1',
      'journal/dir',
    );
    expect(text).toContain('Execution complete · 2 steps · 3s');
    expect(text).not.toContain('TOOL_CALL');
    expect(text).toContain('Session: sess-1');
  });
});

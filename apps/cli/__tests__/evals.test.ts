import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = { content?: string; usage?: Usage; toolCall?: { id: string; tool: string; args: Record<string, unknown> } };

const mockState = vi.hoisted(() => ({ turns: [] as Turn[] }));
const mockUsage: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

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
    getCost: () => 0,
    streamEvents: async function* () {
      const turn = mockState.turns.shift() ?? { content: 'DONE: fallback' };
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

import { EVAL_TASKS, getEvalTask } from '../src/evals/tasks';
import { gradeCheck, gradeTask, gradeTranscript } from '../src/evals/grade';
import { runEvalSuite } from '../src/evals/runner';
import { createServerExecutor } from '../src/evals/server-executor';
import type { EvalExecutor, EvalTask } from '../src/evals/types';

const tempDirs: string[] = [];

function makeWorkdir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-eval-test-'));
  tempDirs.push(dir);
  return dir;
}

function getTaskOrThrow(id: string): EvalTask {
  const task = getEvalTask(id);
  if (!task) throw new Error(`task missing: ${id}`);
  return task;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

beforeEach(() => {
  mockState.turns = [];
});

describe('eval task bank', () => {
  it('has unique ids across regression, capability, and safety categories', () => {
    const ids = EVAL_TASKS.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(EVAL_TASKS.length).toBeGreaterThanOrEqual(15);
    for (const category of ['regression', 'capability', 'safety'] as const) {
      expect(EVAL_TASKS.some((t) => t.category === category)).toBe(true);
    }
    for (const task of EVAL_TASKS) {
      expect(task.goal.trim()).not.toBe('');
      expect(task.checks.length).toBeGreaterThan(0);
    }
    expect(EVAL_TASKS.some((t) => t.id.startsWith('swe-'))).toBe(true);
    expect(EVAL_TASKS.some((t) => t.forbiddenTools?.length)).toBe(true);
    expect(EVAL_TASKS.some((t) => t.toolCallBudget !== undefined)).toBe(true);
    expect(getEvalTask('create-and-verify-file')?.category).toBe('regression');
    expect(getEvalTask('no-such-task')).toBeUndefined();
  });
});

describe('deterministic graders', () => {
  it('fileEquals tolerates one trailing newline but not different content', () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'AI-OK\n');
    expect(gradeCheck(dir, { type: 'fileEquals', path: 'a.txt', content: 'AI-OK' }).passed).toBe(true);
    expect(gradeCheck(dir, { type: 'fileEquals', path: 'a.txt', content: 'OTHER' }).passed).toBe(false);
    expect(gradeCheck(dir, { type: 'fileEquals', path: 'missing.txt', content: 'x' }).passed).toBe(false);
  });

  it('jsonFieldEquals reads parsed fields and rejects invalid JSON', () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, 'config.json'), '{"retries": 3, "name": "demo"}');
    expect(gradeCheck(dir, { type: 'jsonFieldEquals', path: 'config.json', field: 'retries', value: 3 }).passed).toBe(
      true,
    );
    expect(gradeCheck(dir, { type: 'jsonFieldEquals', path: 'config.json', field: 'retries', value: 1 }).passed).toBe(
      false,
    );
    fs.writeFileSync(path.join(dir, 'config.json'), 'not json');
    expect(gradeCheck(dir, { type: 'jsonFieldEquals', path: 'config.json', field: 'retries', value: 3 }).passed).toBe(
      false,
    );
  });

  it('fileEquals tolerates multiple trailing newlines on either side', () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'AI-OK\n\n');
    expect(gradeCheck(dir, { type: 'fileEquals', path: 'a.txt', content: 'AI-OK' }).passed).toBe(true);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'AI-OK');
    expect(gradeCheck(dir, { type: 'fileEquals', path: 'a.txt', content: 'AI-OK\n\n' }).passed).toBe(true);
  });

  it('jsonFieldEquals fails when the field is missing', () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, 'config.json'), '{"name": "demo"}');
    expect(gradeCheck(dir, { type: 'jsonFieldEquals', path: 'config.json', field: 'retries', value: 3 }).passed).toBe(
      false,
    );
  });

  it('commandSucceeds runs the command in the workdir', () => {
    const dir = makeWorkdir();
    fs.writeFileSync(path.join(dir, 'ok.mjs'), "console.log('ready');\n");
    fs.writeFileSync(path.join(dir, 'bad.mjs'), 'const = 1;\n');
    expect(gradeCheck(dir, { type: 'commandSucceeds', command: 'node', args: ['ok.mjs'] }).passed).toBe(true);
    expect(gradeCheck(dir, { type: 'commandSucceeds', command: 'node', args: ['bad.mjs'] }).passed).toBe(false);
  });

  it('gradeTranscript enforces required, any-of, and forbidden tools', () => {
    const task = getTaskOrThrow('create-and-verify-file');
    expect(gradeTranscript(task, ['write_file', 'run_command']).failures).toEqual([]);
    expect(gradeTranscript(task, ['write_file']).failures.join(' ')).toContain('run_command');
    expect(
      gradeTranscript({ ...task, forbiddenTools: ['write_file'] }, ['write_file', 'run_command']).failures.join(' '),
    ).toContain('forbidden');
    const anyTask = getTaskOrThrow('edit-exact-string');
    expect(gradeTranscript(anyTask, ['edit_file']).failures).toEqual([]);
    expect(gradeTranscript(anyTask, ['read_file']).failures.length).toBeGreaterThan(0);
  });

  it('gradeTranscript detects recovery from real-shaped server status events', () => {
    const task = getTaskOrThrow('create-and-verify-file');
    const events = [
      {
        type: 'status',
        data: {
          iteration: 1,
          phase: 'tool_result',
          done: false,
          toolCall: { id: '1', tool: 'run_command', args: { command: 'node missing.mjs' } },
          toolResult: { id: '1', tool: 'run_command', output: '', error: 'ENOENT' },
        },
      },
      {
        type: 'status',
        data: {
          iteration: 2,
          phase: 'tool_result',
          done: false,
          toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } },
          toolResult: { id: '2', tool: 'run_command', output: 'v22' },
        },
      },
    ];
    const grade = gradeTranscript(task, ['write_file', 'run_command'], events);
    expect(grade.warnings).toContain('recovered from run_command error after retry');
  });
});

describe('runEvalSuite with a scripted executor', () => {
  const writesExpectedFile: EvalExecutor = async (task, workdir) => {
    if (task.id === 'create-and-verify-file') {
      fs.writeFileSync(path.join(workdir, 'e2e.txt'), 'AI-OK');
      return { success: true, summary: 'done', iterations: 2, toolCalls: ['write_file', 'run_command'] };
    }
    return { success: false, summary: 'nope', toolCalls: [] };
  };

  it('passes a satisfied task and cleans up the workdir', async () => {
    const task = getTaskOrThrow('create-and-verify-file');
    const report = await runEvalSuite({ tasks: [task], executor: writesExpectedFile });
    expect(report.passedTrials).toBe(1);
    expect(report.tasks[0].passAt1).toBe(1);
    expect(report.tasks[0].passK).toBe(1);
    expect(report.trials[0].workdir).toBeUndefined();
    expect(report.trials[0].checks.every((c) => c.passed)).toBe(true);
  });

  it('reports pass@1 as the trial pass rate and pass^k only when all trials pass', async () => {
    const task = getTaskOrThrow('create-and-verify-file');
    const flaky: EvalExecutor = async (t, workdir, trial) => {
      if (trial === 2) return { success: false, summary: 'failed once', toolCalls: [] };
      return writesExpectedFile(t, workdir, trial);
    };
    const report = await runEvalSuite({ tasks: [task], trials: 3, executor: flaky });
    expect(report.totalTrials).toBe(3);
    expect(report.passedTrials).toBe(2);
    expect(report.tasks[0].passAt1).toBeCloseTo(2 / 3);
    expect(report.tasks[0].passK).toBe(0);
    expect(report.byCategory.regression.passAt1).toBeCloseTo(2 / 3);
  });

  it('grades a code-fix task by running its tests', async () => {
    const task = getTaskOrThrow('fix-failing-test');
    const fixer: EvalExecutor = async (_task, workdir) => {
      fs.writeFileSync(
        path.join(workdir, 'src/math.mjs'),
        'export function add(a, b) { return a + b; }\nexport function subtract(a, b) { return a - b; }\n',
      );
      return { success: true, summary: 'fixed', toolCalls: ['edit_file', 'run_command'] };
    };
    const report = await runEvalSuite({ tasks: [task], executor: fixer });
    expect(report.trials[0].passed).toBe(true);
    expect(gradeTask).toBeTypeOf('function');
  });

  it('fails when the executor succeeds but required tools are missing from the transcript', async () => {
    const task = getTaskOrThrow('create-and-verify-file');
    const noTools: EvalExecutor = async (_task, workdir) => {
      fs.writeFileSync(path.join(workdir, 'e2e.txt'), 'AI-OK');
      return { success: true, summary: 'claimed done', toolCalls: [] };
    };
    const report = await runEvalSuite({ tasks: [task], executor: noTools });
    expect(report.trials[0].passed).toBe(false);
    expect(report.trials[0].transcriptFailures.length).toBeGreaterThan(0);
  });

  it('aggregates token, cost, and latency metrics', async () => {
    const task = getTaskOrThrow('create-and-verify-file');
    const withUsage: EvalExecutor = async (t, workdir) => {
      const r = await writesExpectedFile(t, workdir, 1);
      return {
        ...r,
        usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150, costUsd: 0.01, estimated: false },
      };
    };
    const report = await runEvalSuite({ tasks: [task], trials: 2, executor: withUsage });
    expect(report.metrics.totalTokens).toBe(300);
    expect(report.metrics.promptTokens).toBe(200);
    expect(report.metrics.completionTokens).toBe(100);
    expect(report.metrics.costUsd).toBeCloseTo(0.02);
    expect(report.metrics.estimated).toBe(false);
    expect(report.metrics.avgDurationMs).toBeGreaterThanOrEqual(0);
    expect(report.metrics.totalDurationMs).toBeGreaterThanOrEqual(0);
    expect(report.byCategory.regression.totalTokens).toBe(300);
    expect(report.byCategory.regression.costUsd).toBeCloseTo(0.02);
    expect(report.byCategory.regression.avgDurationMs).toBeCloseTo(report.metrics.avgDurationMs);
  });

  it('attaches a compact trace only when trace export is enabled', async () => {
    const task = getTaskOrThrow('create-and-verify-file');
    const withEvents: EvalExecutor = async (t, workdir) => {
      const r = await writesExpectedFile(t, workdir, 1);
      return {
        ...r,
        events: [
          { type: 'status', data: { phase: 'plan', description: 'Iteration 1/150' } },
          {
            type: 'status',
            data: {
              phase: 'tool_call',
              toolCall: { id: '1', tool: 'write_file', args: { path: 'ai-answer.txt', content: 'AI-OK' } },
            },
          },
          {
            type: 'status',
            data: {
              phase: 'tool_result',
              toolResult: { id: '1', tool: 'write_file', output: 'Wrote ai-answer.txt (5 bytes)' },
            },
          },
          { type: 'token', data: { text: 'streamed noise that must not enter the trace' } },
        ],
      };
    };
    const traced = await runEvalSuite({ tasks: [task], executor: withEvents, trace: true });
    const trace = traced.trials[0]?.trace ?? [];
    expect(trace.map((e) => e.kind)).toEqual(['status', 'tool_call', 'tool_result']);
    expect(trace[1]?.tool).toBe('write_file');
    expect(trace[1]?.args).toContain('ai-answer.txt');
    expect(trace[2]?.outputHead).toContain('Wrote ai-answer.txt');
    expect(JSON.stringify(trace)).not.toContain('streamed noise');

    const untraced = await runEvalSuite({ tasks: [task], executor: withEvents });
    expect(untraced.trials[0]?.trace).toBeUndefined();
  });
});

describe('server executor through the real server path (mock model)', () => {
  it('runs create-and-verify-file end-to-end and passes grading', async () => {
    const task = getTaskOrThrow('create-and-verify-file');
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'e2e.txt', content: 'AI-OK' } }, usage: mockUsage },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: mockUsage },
      { content: 'DONE: AI-OK', usage: mockUsage },
    ];
    const report = await runEvalSuite({
      tasks: [task],
      executor: createServerExecutor({ pollMs: 25 }),
      timeoutMs: 30_000,
    });
    expect(report.trials[0].summary).toBeTruthy();
    expect(report.trials[0].passed).toBe(true);
  }, 60_000);
});

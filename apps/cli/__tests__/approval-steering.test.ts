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
  captured: [] as string[][],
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
    streamEvents: async function* (req: { messages: Array<{ content: string }> }) {
      mockState.captured.push(req.messages.map((m) => m.content));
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

import { JobLoop } from '../src/cil/job-loop';
import { ToolExecutor } from '../src/cil/tools';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { ExecutionJournal } from '../src/journal/execution-journal';
import { CliApprovalPort, type ApprovalPort, type ApprovalPortRequest } from '../src/utils/approval-port';

const GOAL = 'build the thing and create out.txt';
const U1: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const U2: Usage = { promptTokens: 4, completionTokens: 1, totalTokens: 5 };
const writeTurn = (usage: Usage): Turn => ({
  toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } },
  usage,
});
const verifyTurn = (usage: Usage): Turn => ({
  toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } },
  usage,
});

const tempDirs: string[] = [];
let testDir = '';

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-approval-'));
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

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

describe('CliApprovalPort fail-closed (#101)', () => {
  it('denies immediately without a TTY (test stdin is a pipe)', async () => {
    const port = new CliApprovalPort();
    const result = await port.request({
      id: 'a1',
      tool: 'write_file',
      permission: 'write',
      risk: 'low',
      targetPath: 'x.txt',
      description: 'Modify: x.txt',
      details: 'd',
    });
    expect(result).toBe(false);
  });
});

describe('ToolExecutor ask-mode gating via ApprovalPort (#101)', () => {
  it('writes when the port approves and captures a structured request', async () => {
    const seen: ApprovalPortRequest[] = [];
    const policy: ApprovalPort = {
      request: async (req) => {
        seen.push(req);
        return true;
      },
    };
    const executor = new ToolExecutor(testDir, true, false, policy);
    const result = await executor.execute({
      id: 'c1',
      tool: 'write_file',
      args: { path: 'out.txt', content: 'hello content' },
    } as any);

    expect(result.error).toBeUndefined();
    expect(result.output).toContain('Wrote out.txt');
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toBe('hello content');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      id: 'c1',
      tool: 'write_file',
      permission: 'write',
      targetPath: expect.stringContaining('out.txt'),
    });
  });

  it('blocks the write when the port denies', async () => {
    const deny: ApprovalPort = { request: async () => false };
    const executor = new ToolExecutor(testDir, true, false, deny);
    const result = await executor.execute({
      id: 'c1',
      tool: 'write_file',
      args: { path: 'denied.txt', content: 'nope' },
    } as any);

    expect(result.error).toContain('rejected');
    expect(fs.existsSync(path.join(testDir, 'denied.txt'))).toBe(false);
  });
});

describe('AgentRuntime live approval queue (#101)', () => {
  function setupRuntime() {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-approval-runtime-'));
    tempDirs.push(cwd);
    const runtime = new AgentRuntime({ cwd, command: 'execute', goal: 'demo' });
    const rendered: ApprovalPortRequest[] = [];
    runtime.attachPresenter({ renderApprovalRequest: (req: ApprovalPortRequest) => rendered.push(req) } as any);
    runtime.attachInputArbiter();
    return { cwd, runtime, rendered };
  }

  function journalEvents(cwd: string, runId: string) {
    return ExecutionJournal.readEvents(cwd, runId);
  }

  it('presents FIFO, answers y/n, and journals REQUESTED/GRANTED/DENIED', async () => {
    const { cwd, runtime, rendered } = setupRuntime();
    const req = (id: string): ApprovalPortRequest => ({
      id,
      tool: 'write_file',
      permission: 'write',
      risk: 'low',
      targetPath: 'x.txt',
      description: 'Modify: x.txt',
      details: 'd',
      diffSummary: '+ hi',
    });

    const p1 = runtime.approvalPort.request(req('a1'));
    const p2 = runtime.approvalPort.request(req('a2'));
    await tick();
    // Only the head is presented.
    expect(rendered.map((r) => r.id)).toEqual(['a1']);
    expect(runtime.hasPendingApproval()).toBe(true);

    expect(runtime.answerPendingApproval('n')).toBe(true);
    await expect(p1).resolves.toBe(false);
    expect(rendered.map((r) => r.id)).toEqual(['a1', 'a2']);

    expect(runtime.answerPendingApproval('yes')).toBe(true);
    await expect(p2).resolves.toBe(true);
    expect(runtime.answerPendingApproval('y')).toBe(false);

    const events = journalEvents(cwd, runtime.meta.runId);
    const approvals = events.filter((e) => e.type.startsWith('APPROVAL_'));
    expect(approvals.map((e) => e.type)).toEqual([
      'APPROVAL_REQUESTED',
      'APPROVAL_REQUESTED',
      'APPROVAL_DENIED',
      'APPROVAL_GRANTED',
    ]);
    const denied = approvals.find((e) => e.type === 'APPROVAL_DENIED')!;
    expect((denied.data as any).outcome).toBe('denied');
    runtime.detachInputArbiter();
  });

  it('abort settles the pending approval as denied/cancelled', async () => {
    const { cwd, runtime } = setupRuntime();
    const controller = new AbortController();
    const pending = runtime.approvalPort.request(
      {
        id: 'a9',
        tool: 'run_command',
        permission: 'execute',
        risk: 'high',
        command: 'rm -rf build',
        description: 'rm -rf build',
        details: 'd',
      },
      controller.signal,
    );
    await tick();
    expect(runtime.hasPendingApproval()).toBe(true);

    controller.abort();
    await expect(pending).resolves.toBe(false);
    expect(runtime.hasPendingApproval()).toBe(false);

    const events = journalEvents(cwd, runtime.meta.runId);
    const denied = events.find((e) => e.type === 'APPROVAL_DENIED');
    expect((denied!.data as any).outcome).toBe('cancelled');
    runtime.detachInputArbiter();
  });
});

describe('JobLoop steering (#103)', () => {
  it('injects queued steering exactly once at the next iteration boundary', async () => {
    const steeringEvents: Array<[string, string]> = [];
    mockState.turns = [writeTurn(U1), verifyTurn(U2)];
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      {
        onSteeringEvent: (kind, text) => steeringEvents.push([kind, text]),
      },
    );
    let steered = false;
    let enqueueResult: boolean | undefined;
    const result = await loop.execute(GOAL, (status) => {
      if (status.phase === 'tool_result' && !steered) {
        steered = true;
        enqueueResult = loop.enqueueSteering('focus on the tests');
      }
    });

    expect(result.success).toBe(true);
    expect(enqueueResult).toBe(true);
    expect(steeringEvents).toEqual([
      ['queued', 'focus on the tests'],
      ['injected', 'focus on the tests'],
    ]);
    // Second generation saw the steering block exactly once.
    const secondCall = mockState.captured[1].join('\n');
    expect(secondCall.split('<STEERING>\nfocus on the tests\n</STEERING>')).toHaveLength(2);
  });

  it('cancel discards queued steering without injecting it', async () => {
    const steeringEvents: Array<[string, string]> = [];
    mockState.turns = [writeTurn(U1), verifyTurn(U2)];
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      {
        onSteeringEvent: (kind, text) => steeringEvents.push([kind, text]),
      },
    );
    const result = await loop.execute(GOAL, (status) => {
      if (status.phase === 'tool_result') {
        loop.enqueueSteering('never applied');
        loop.cancel('stop now');
      }
    });

    expect(result.success).toBe(false);
    expect(steeringEvents).toEqual([['queued', 'never applied']]);
  });

  it('enqueueSteering enforces empty/length/queue caps', () => {
    const loop = new JobLoop(testDir, 5);
    expect(loop.enqueueSteering('   ')).toBe(false);
    expect(loop.enqueueSteering('x'.repeat(4001))).toBe(false);
    for (let i = 0; i < 10; i++) {
      expect(loop.enqueueSteering(`msg ${i}`)).toBe(true);
    }
    expect(loop.enqueueSteering('one too many')).toBe(false);
  });
});

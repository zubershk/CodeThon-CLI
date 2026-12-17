import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = {
  content?: string;
  usage?: Usage;
  delayMs?: number;
  toolCall?: { id: string; tool: string; args: Record<string, unknown> };
};

const mockState = vi.hoisted(() => ({
  turns: [] as Turn[],
  captured: [] as string[][],
  capturedTools: [] as string[][],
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
    getCost: () => 0,
    streamEvents: async function* (req: { messages: Array<{ content: string }>; tools?: Array<{ name: string }> }) {
      mockState.captured.push(req.messages.map((m) => m.content));
      mockState.capturedTools.push((req.tools ?? []).map((t) => t.name));
      const turn = mockState.turns.shift() ?? { content: 'DONE: fallback' };
      if (turn.delayMs) await new Promise((r) => setTimeout(r, turn.delayMs));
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

import { JobLoop, type SubagentEvent } from '../src/cil/job-loop';
import { ToolExecutor } from '../src/cil/tools';
import { SessionStore } from '../src/sessions/session-store';

const GOAL = 'build the thing and create out.txt';
const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const writeTurn = (id: string, delayMs?: number): Turn => ({
  toolCall: { id, tool: 'write_file', args: { path: 'out.txt', content: 'hi' } },
  usage: U,
  delayMs,
});
const verifyTurn = (id: string): Turn => ({
  toolCall: { id, tool: 'run_command', args: { command: 'node --version' } },
  usage: U,
});
const pollTurn = (id: string, delayMs: number, args: Record<string, unknown> = {}): Turn => ({
  toolCall: { id, tool: 'task_status', args },
  usage: U,
  delayMs,
});

const tempDirs: string[] = [];
let testDir = '';

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  mockState.capturedTools = [];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-bg-subagent-'));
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

function allCaptured(): string {
  return mockState.captured.map((c) => c.join('\n')).join('\n---\n');
}

describe('background subagents (#167)', () => {
  it('returns a running handle, parent proceeds, completion injected exactly once', async () => {
    const store = new SessionStore('proj-bg-completion');
    const events: SubagentEvent[] = [];
    // Generation-start order (shared FIFO queue): parent-task,
    // child-write (slow), parent-poll (fast), parent-poll (slow),
    // child-verify, child-done, parent-write, parent-verify, parent-done.
    mockState.turns = [
      {
        toolCall: { id: '1', tool: 'task', args: { prompt: 'create out.txt', background: true, maxIterations: 5 } },
        usage: U,
      },
      writeTurn('c1', 300),
      pollTurn('2', 120),
      pollTurn('3', 250),
      verifyTurn('c2'),
      { content: 'DONE: child wrote out.txt', usage: U },
      writeTurn('2'),
      verifyTurn('3'),
      { content: 'DONE: parent finished while child worked', usage: U },
    ];
    const steering: Array<{ kind: string; text: string }> = [];
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      {
        subagentSessionStore: store,
        onSubagentEvent: (e) => events.push(e),
        onSteeringEvent: (kind, text) => steering.push({ kind, text }),
      },
    );
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toBe('hi');

    const captured = allCaptured();
    // Immediate running handle from the task tool.
    expect(captured).toContain('"background":true');
    expect(captured).toContain('"status":"running"');
    // task_status transitioned running -> completed (evidence carried).
    expect(captured).toContain('"status":"completed"');
    expect(captured).toContain('"success":true');
    // Completion surfaced exactly once, attributed, at a boundary. The
    // injected block then persists in conversation history (re-sent in
    // later generations), so count injections via the steering seam
    // and the block count in the final generation — not across all
    // captures joined.
    expect(steering.filter((e) => e.kind === 'injected' && e.text.includes('SUBAGENT_COMPLETED'))).toHaveLength(1);
    const finalGen = mockState.captured[mockState.captured.length - 1].join('\n');
    expect(finalGen.split('<SUBAGENT_COMPLETED').length - 1).toBe(1);
    expect(captured).toContain('status="completed"');
    // task_status advertised alongside task.
    expect(mockState.capturedTools[0]).toContain('task_status');

    expect(events.map((e) => e.kind)).toEqual(['started', 'completed']);
    const childMeta = store.listSessions().find((s) => s.kind === 'subagent');
    expect(childMeta?.title).toBe('create out.txt');
    expect(events[1].sessionId).toBe(childMeta!.sessionId);
  }, 30_000);

  it('task_status cancel stops only the child; parent finishes promptly', async () => {
    const store = new SessionStore('proj-bg-cancel');
    const events: SubagentEvent[] = [];
    // A real long-running command (script file): `node -e "...;..."` would
    // be rejected by BLOCKED_PATTERNS instantly, so the child would never
    // actually block and would race the parent for shared-FIFO turns.
    fs.writeFileSync(path.join(testDir, 'sleep.mjs'), 'setTimeout(() => {}, 30000);\n');
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: 'sleep a long time', background: true } }, usage: U },
      { toolCall: { id: 'c1', tool: 'run_command', args: { command: 'node sleep.mjs' } }, usage: U },
      pollTurn('2', 50, { cancel: true }),
      writeTurn('3'),
      verifyTurn('4'),
      { content: 'DONE: parent after cancel', usage: U },
    ];
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      {
        subagentSessionStore: store,
        onSubagentEvent: (e) => events.push(e),
      },
    );
    const started = Date.now();
    const result = await loop.execute(GOAL);
    const elapsedMs = Date.now() - started;

    expect(result.success).toBe(true);
    expect(elapsedMs).toBeLessThan(15_000);
    const captured = allCaptured();
    expect(captured).toContain('"cancelRequested":true');
    expect(captured).toContain('SUBAGENT_COMPLETED');
    expect(captured).toContain('status="failed"');
    expect(events.map((e) => e.kind)).toEqual(['started', 'failed']);
  }, 30_000);

  it('parent cancel aborts background children', async () => {
    const store = new SessionStore('proj-bg-parent-cancel');
    const events: SubagentEvent[] = [];
    // Real long-running child command (see the cancel test above for why
    // the `node -e "...;..."` form would be blocked instantly).
    fs.writeFileSync(path.join(testDir, 'sleep.mjs'), 'setTimeout(() => {}, 30000);\n');
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: 'sleep a long time', background: true } }, usage: U },
      { toolCall: { id: 'c1', tool: 'run_command', args: { command: 'node sleep.mjs' } }, usage: U },
      { content: 'still working', usage: U, delayMs: 5000 },
    ];
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      {
        subagentSessionStore: store,
        onSubagentEvent: (e) => events.push(e),
      },
    );
    const started = Date.now();
    setTimeout(() => loop.cancel('stop now'), 600);
    const result = await loop.execute(GOAL);
    const elapsedMs = Date.now() - started;

    expect(result.success).toBe(false);
    expect(elapsedMs).toBeLessThan(15_000);
    await vi.waitFor(() => expect(events.map((e) => e.kind)).toContain('failed'), { timeout: 5000 });
  }, 30_000);

  it('unknown sessionId returns structured unknown status, not a throw', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task_status', args: { sessionId: 'bg-nope' } }, usage: U },
      writeTurn('2'),
      verifyTurn('3'),
      { content: 'DONE: parent done', usage: U },
    ];
    const loop = new JobLoop(testDir, 40, false, false, false, {}, {});
    const result = await loop.execute(GOAL);
    expect(result.success).toBe(true);
    expect(allCaptured()).toContain('"status":"unknown"');
  }, 30_000);
});

describe('ToolExecutor task/task_status gating (#167)', () => {
  it('without runners: both definitions hidden, calls refused structurally', async () => {
    const executor = new ToolExecutor(testDir);
    expect(executor.getProviderToolDefinitions().some((d) => d.name === 'task')).toBe(false);
    expect(executor.getProviderToolDefinitions().some((d) => d.name === 'task_status')).toBe(false);
    const bg = await executor.execute({
      id: 'x',
      tool: 'task',
      args: { prompt: 'do it', background: true },
    } as any);
    expect(bg.output).toContain('depth limit');
    const st = await executor.execute({ id: 'y', tool: 'task_status', args: {} } as any);
    expect(st.output).toContain('depth limit');
  });

  it('with runners: background flag forwarded; status runner called with sessionId/cancel', async () => {
    const seen: Array<Record<string, unknown>> = [];
    const executor = new ToolExecutor(
      testDir,
      false,
      false,
      undefined,
      undefined,
      async (req) => {
        seen.push({ task: req });
        return { background: true, sessionId: 'bg-1', status: 'running' };
      },
      undefined,
      undefined,
      async (req) => {
        seen.push({ status: req });
        return { sessionId: req.sessionId ?? 'all', status: 'running', cancelRequested: req.cancel === true };
      },
    );
    expect(executor.getProviderToolDefinitions().some((d) => d.name === 'task_status')).toBe(true);
    const bg = await executor.execute({
      id: 'a',
      tool: 'task',
      args: { prompt: 'make tea', background: true },
    } as any);
    expect(bg.output).toContain('"status":"running"');
    const st = await executor.execute({
      id: 'b',
      tool: 'task_status',
      args: { sessionId: 'bg-1', cancel: true },
    } as any);
    expect(st.output).toContain('"sessionId":"bg-1"');
    expect(seen).toEqual([
      { task: expect.objectContaining({ prompt: 'make tea', background: true }) },
      { status: { sessionId: 'bg-1', cancel: true } },
    ]);
  });
});

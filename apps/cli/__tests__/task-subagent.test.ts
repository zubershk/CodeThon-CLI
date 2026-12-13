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
const writeTurn = (id: string): Turn => ({
  toolCall: { id, tool: 'write_file', args: { path: 'out.txt', content: 'hi' } },
  usage: U,
});
const verifyTurn = (id: string): Turn => ({
  toolCall: { id, tool: 'run_command', args: { command: 'node --version' } },
  usage: U,
});

const tempDirs: string[] = [];
let testDir = '';

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  mockState.capturedTools = [];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-subagent-'));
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

describe('task subagent delegation (#123)', () => {
  it('child completes in its own session; parent receives structured evidence', async () => {
    const store = new SessionStore('proj-subagent-delegation');
    const events: SubagentEvent[] = [];
    mockState.turns = [
      {
        toolCall: { id: '1', tool: 'task', args: { prompt: 'create out.txt', title: 'make out', maxIterations: 5 } },
        usage: U,
      },
      writeTurn('c1'),
      verifyTurn('c2'),
      writeTurn('2'),
      verifyTurn('3'),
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
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(testDir, 'out.txt'), 'utf-8')).toBe('hi');
    // Parent generation after delegation saw the structured result.
    expect(allCaptured()).toContain('"success":true');
    // task tool advertised to the parent model.
    expect(mockState.capturedTools[0]).toContain('task');

    // Lifecycle events in order.
    expect(events.map((e) => e.kind)).toEqual(['started', 'completed']);

    // Child session persisted with its own records.
    const childMeta = store.listSessions().find((s) => s.kind === 'subagent');
    expect(childMeta).toBeDefined();
    expect(childMeta!.title).toBe('make out');
    expect(events[1].sessionId).toBe(childMeta!.sessionId);
    const loaded = store.loadSession(childMeta!.sessionId)!;
    const types = loaded.records.map((r) => r.type);
    expect(types).toContain('usage');
    expect(types).toContain('checkpoint');
  }, 30_000);

  it('nested task call inside a child is refused with a structured error', async () => {
    const store = new SessionStore('proj-subagent-depth');
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: GOAL } }, usage: U },
      { toolCall: { id: 'c1', tool: 'task', args: { prompt: 'grandchild' } }, usage: U },
      writeTurn('c2'),
      verifyTurn('c3'),
      writeTurn('2'),
      verifyTurn('3'),
    ];
    const loop = new JobLoop(testDir, 40, false, false, false, {}, { subagentSessionStore: store });
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(allCaptured()).toContain('depth limit reached');
    // Only one subagent session exists (no grandchild session).
    expect(store.listSessions().filter((s) => s.kind === 'subagent')).toHaveLength(1);
  }, 30_000);

  it('child iteration budget caps the run and reports failure honestly', async () => {
    const store = new SessionStore('proj-subagent-budget');
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: 'create out.txt', maxIterations: 2 } }, usage: U },
      { content: 'still working' },
      { content: 'still working' },
      writeTurn('2'),
      verifyTurn('3'),
    ];
    const loop = new JobLoop(testDir, 40, false, false, false, {}, { subagentSessionStore: store });
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(allCaptured()).toContain('"success":false');
    expect(allCaptured()).toContain('"iterations":2');
  }, 30_000);

  it('parent cancel aborts the child promptly (no hang on the child command)', async () => {
    const store = new SessionStore('proj-subagent-cancel');
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: 'sleep a long time' } }, usage: U },
      {
        toolCall: { id: 'c1', tool: 'run_command', args: { command: 'node -e "setTimeout(() => {}, 30000)"' } },
        usage: U,
      },
    ];
    const loop = new JobLoop(testDir, 40, false, false, false, {}, { subagentSessionStore: store });
    const started = Date.now();
    setTimeout(() => loop.cancel('stop now'), 600);
    const result = await loop.execute(GOAL);
    const elapsedMs = Date.now() - started;

    expect(result.success).toBe(false);
    expect(elapsedMs).toBeLessThan(15_000);
  }, 30_000);
});

describe('ToolExecutor task gating (#123)', () => {
  it('without a runner: task definition hidden and calls refused structurally', async () => {
    const executor = new ToolExecutor(testDir);
    expect(executor.getProviderToolDefinitions().some((d) => d.name === 'task')).toBe(false);
    const refused = await executor.execute({ id: 'x', tool: 'task', args: { prompt: 'do it' } } as any);
    expect(refused.output).toContain('depth limit');
    const empty = await executor.execute({ id: 'y', tool: 'task', args: { prompt: '  ' } } as any);
    expect(empty.output).toContain('non-empty prompt');
  });

  it('with a runner: definition advertised and result passed through as JSON', async () => {
    const executor = new ToolExecutor(testDir, false, false, undefined, undefined, async (req) => ({
      success: true,
      summary: `did: ${req.prompt}`,
      sessionId: 'child-1',
      iterations: 3,
    }));
    expect(executor.getProviderToolDefinitions().some((d) => d.name === 'task')).toBe(true);
    const result = await executor.execute({ id: 'z', tool: 'task', args: { prompt: 'make tea' } } as any);
    expect(result.output).toContain('"success":true');
    expect(result.output).toContain('did: make tea');
  });
});

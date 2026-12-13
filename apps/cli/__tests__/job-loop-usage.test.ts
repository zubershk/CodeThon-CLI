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
  mode: 'generate' as 'native' | 'text-streamEvents' | 'text-legacy-stream' | 'generate' | 'router',
  turns: [] as Turn[],
  routerResponses: [] as string[],
  routerRecords: [] as Array<[string, string, number, number, number]>,
  streamCalls: 0,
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

vi.mock('../src/llm/index', () => {
  const nextTurn = (): Turn => mockState.turns.shift() ?? { content: 'DONE: fallback' };
  return {
    createProvider: () => ({
      name: 'mock',
      supportsTools: mockState.mode === 'native',
      // Distinct input/output rates so pricing mistakes are visible.
      getCost: (input: number, output: number) => (input * 2 + output * 10) / 1_000_000,
      streamEvents:
        mockState.mode === 'native' || mockState.mode === 'text-streamEvents'
          ? async function* () {
              const turn = nextTurn();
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
            }
          : undefined,
      stream:
        mockState.mode === 'text-legacy-stream'
          ? async function* () {
              mockState.streamCalls++;
              const turn = nextTurn();
              if (turn.content) yield turn.content;
            }
          : undefined,
      generate: async () => {
        // Sentinel: in streamed modes, reaching generate() is a routing failure.
        if (mockState.mode === 'text-streamEvents' || mockState.mode === 'text-legacy-stream') {
          return {
            content: 'DONE: wrong path',
            usage: { promptTokens: 999, completionTokens: 999, totalTokens: 1998 },
          };
        }
        const turn = nextTurn();
        return { content: turn.content ?? 'DONE: fallback', usage: turn.usage };
      },
    }),
    LLMRouter: class {
      async callWithFallback() {
        return {
          response: mockState.routerResponses.shift() ?? 'DONE: fallback',
          model: 'gpt-4o-mini',
          providerName: 'openai',
          usage: undefined,
        };
      }
    },
    CostTracker: class {
      recordUsage(model: string, provider: string, inputTokens: number, outputTokens: number, cost: number) {
        mockState.routerRecords.push([model, provider, inputTokens, outputTokens, cost]);
      }
    },
  };
});

import { JobLoop } from '../src/cil/job-loop';
import { SessionStore } from '../src/sessions/session-store';

const GOAL = 'build the project and create usage.txt';
const U1: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const U2: Usage = { promptTokens: 4, completionTokens: 1, totalTokens: 5 };
const WRITE_CALL = 'TOOL_CALL: {"id":"1","tool":"write_file","args":{"path":"usage.txt","content":"hi"}}';
const VERIFY_CALL = 'TOOL_CALL: {"id":"2","tool":"run_command","args":{"command":"npm --version"}}';

const writeNativeTurn = (usage: Usage): Turn => ({
  toolCall: { id: '1', tool: 'write_file', args: { path: 'usage.txt', content: 'hi' } },
  usage,
});
const verifyNativeTurn = (usage: Usage): Turn => ({
  toolCall: { id: '2', tool: 'run_command', args: { command: 'npm --version' } },
  usage,
});
const textTurn = (content: string, usage?: Usage): Turn => ({ content, usage });

const suiteHome = process.env.CODETHON_HOME;
let testDir = '';
const tempHomes: string[] = [];

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-usage-home-'));
  tempHomes.push(home);
  process.env.CODETHON_HOME = home;
  return home;
}

beforeEach(() => {
  mockState.mode = 'generate';
  mockState.turns = [];
  mockState.routerResponses = [];
  mockState.routerRecords = [];
  mockState.streamCalls = 0;
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-usage-'));
});

afterEach(() => {
  if (suiteHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = suiteHome;
  for (const d of tempHomes.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
});

describe('JobLoop usage accounting (#73)', () => {
  it('native tool-calling path: cumulative totals from finish-event usage', async () => {
    mockState.mode = 'native';
    // Completion is accepted post-tool after the write+verify generations.
    mockState.turns = [writeNativeTurn(U1), verifyNativeTurn(U2)];

    const loop = new JobLoop(testDir, 5);
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(result.usage).toBeDefined();
    expect(result.usage).toMatchObject({ promptTokens: 7, completionTokens: 3, totalTokens: 10, estimated: false });
    expect(result.usage!.costUsd).toBeCloseTo((7 * 2 + 3 * 10) / 1_000_000, 12);
    expect(fs.readFileSync(path.join(testDir, 'usage.txt'), 'utf-8')).toBe('hi');
  });

  it('streamed text path uses the typed stream and its finish usage (not generate)', async () => {
    mockState.mode = 'text-streamEvents';
    mockState.turns = [textTurn(WRITE_CALL, U1), textTurn(VERIFY_CALL, U2)];

    const loop = new JobLoop(testDir, 5);
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    // The generate() sentinel returns 999s; seeing 7/3/10 proves the typed stream was used.
    expect(result.usage).toMatchObject({ promptTokens: 7, completionTokens: 3, totalTokens: 10, estimated: false });
    expect(result.usage!.costUsd).toBeCloseTo((7 * 2 + 3 * 10) / 1_000_000, 12);
    expect(fs.readFileSync(path.join(testDir, 'usage.txt'), 'utf-8')).toBe('hi');
  });

  it('legacy stream-only path estimates tokens and flags them estimated', async () => {
    mockState.mode = 'text-legacy-stream';
    mockState.turns = [textTurn(WRITE_CALL), textTurn(VERIFY_CALL)];

    const loop = new JobLoop(testDir, 5);
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(mockState.streamCalls).toBe(2);
    expect(result.usage).toBeDefined();
    expect(result.usage!.estimated).toBe(true);
    expect(result.usage!.promptTokens).toBeGreaterThan(0);
    expect(result.usage!.completionTokens).toBeGreaterThan(0);
    expect(result.usage!.totalTokens).toBe(result.usage!.promptTokens + result.usage!.completionTokens);
    expect(result.usage!.costUsd).toBeGreaterThan(0);
    expect(result.usage!.costUsd).toBeCloseTo(
      (result.usage!.promptTokens * 2 + result.usage!.completionTokens * 10) / 1_000_000,
      12,
    );
  });

  it('generate path aggregates reported usage identically', async () => {
    mockState.mode = 'generate';
    mockState.turns = [textTurn(WRITE_CALL, U1), textTurn(VERIFY_CALL, U2)];

    const loop = new JobLoop(testDir, 5);
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(result.usage).toMatchObject({ promptTokens: 7, completionTokens: 3, totalTokens: 10, estimated: false });
    expect(result.usage!.costUsd).toBeCloseTo((7 * 2 + 3 * 10) / 1_000_000, 12);
  });

  it('router fallback estimates, flags estimated, and prices from the registry (never silent 0)', async () => {
    mockState.mode = 'router';
    mockState.routerResponses = [WRITE_CALL, VERIFY_CALL];

    const loop = new JobLoop(testDir, 5, false, false, true);
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(result.usage).toBeDefined();
    expect(result.usage!.estimated).toBe(true);
    expect(result.usage!.promptTokens).toBeGreaterThan(0);
    expect(result.usage!.completionTokens).toBeGreaterThan(0);

    // CostTracker got registry-priced costs for gpt-4o-mini (0.15 in / 0.6 out per 1M).
    expect(mockState.routerRecords).toHaveLength(2);
    let costSum = 0;
    let inSum = 0;
    let outSum = 0;
    for (const [model, provider, tokensIn, tokensOut, cost] of mockState.routerRecords) {
      expect(model).toBe('gpt-4o-mini');
      expect(provider).toBe('openai');
      expect(cost).toBeGreaterThan(0);
      expect(cost).toBeCloseTo((tokensIn * 0.15 + tokensOut * 0.6) / 1_000_000, 12);
      costSum += cost;
      inSum += tokensIn;
      outSum += tokensOut;
    }
    // JobResult totals are the same numbers the CostTracker recorded.
    expect(result.usage!.promptTokens).toBe(inSum);
    expect(result.usage!.completionTokens).toBe(outSum);
    expect(result.usage!.costUsd).toBeCloseTo(costSum, 12);
  });

  it('persists per-turn usage to the session store and resumes cumulative totals via initialUsage', async () => {
    makeHome();
    const store = new SessionStore('proj-usage-persist');
    const session = store.createSession({ kind: 'run', title: 'persist test' });
    const persist = (
      usage: {
        promptTokens: number;
        completionTokens: number;
        totalTokens: number;
        costUsd: number;
        estimated: boolean;
      },
      iteration: number,
    ) => {
      store.appendRecord(session.sessionId, 'usage', { ...usage, iteration });
    };

    mockState.mode = 'generate';
    mockState.turns = [textTurn(WRITE_CALL, U1), textTurn(VERIFY_CALL, U2)];
    const first = new JobLoop(testDir, 5, false, false, false, {}, { onUsageRecord: persist });
    const result1 = await first.execute(GOAL);
    expect(result1.success).toBe(true);
    expect(result1.usage).toMatchObject({ promptTokens: 7, completionTokens: 3, totalTokens: 10, estimated: false });

    const persisted1 = store.loadSession(session.sessionId)!;
    const usageRecords1 = persisted1.records.filter((r) => r.type === 'usage');
    expect(usageRecords1).toHaveLength(2);
    expect(usageRecords1.map((r) => r.data.iteration)).toEqual([0, 1]);
    const sum = (recs: typeof usageRecords1, key: string) => recs.reduce((s, r) => s + (r.data[key] as number), 0);
    expect(sum(usageRecords1, 'promptTokens')).toBe(7);
    expect(sum(usageRecords1, 'completionTokens')).toBe(3);
    expect(sum(usageRecords1, 'totalTokens')).toBe(10);

    // Resume: a fresh loop seeded with the persisted totals accumulates on top.
    const V1: Usage = { promptTokens: 1, completionTokens: 1, totalTokens: 2 };
    const V2: Usage = { promptTokens: 2, completionTokens: 1, totalTokens: 3 };
    mockState.turns = [textTurn(WRITE_CALL, V1), textTurn(VERIFY_CALL, V2)];
    const second = new JobLoop(
      testDir,
      5,
      false,
      false,
      false,
      {},
      {
        onUsageRecord: persist,
        initialUsage: result1.usage,
      },
    );
    const result2 = await second.execute(GOAL);

    expect(result2.success).toBe(true);
    expect(result2.usage).toMatchObject({ promptTokens: 10, completionTokens: 5, totalTokens: 15, estimated: false });
    expect(result2.usage!.costUsd).toBeCloseTo((10 * 2 + 5 * 10) / 1_000_000, 12);

    const persisted2 = store.loadSession(session.sessionId)!;
    const usageRecords2 = persisted2.records.filter((r) => r.type === 'usage');
    expect(usageRecords2).toHaveLength(4);
    expect(sum(usageRecords2, 'promptTokens')).toBe(10);
    expect(sum(usageRecords2, 'completionTokens')).toBe(5);
    expect(sum(usageRecords2, 'totalTokens')).toBe(15);
  });

  it('seeded initial usage counts toward budgets', async () => {
    mockState.mode = 'generate';
    mockState.turns = [textTurn('DONE: created usage.txt', U1)];
    const loop = new JobLoop(
      testDir,
      5,
      false,
      false,
      false,
      { maxTokens: 10 },
      {
        initialUsage: { promptTokens: 20, completionTokens: 0, totalTokens: 20, costUsd: 0, estimated: false },
      },
    );

    const result = await loop.execute(GOAL);

    expect(result.success).toBe(false);
    expect(result.summary).toContain('Budget exhausted');
    expect(result.usage).toMatchObject({ promptTokens: 20, totalTokens: 20 });
  });
});

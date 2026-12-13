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

import { JobLoop, type TurnUsage } from '../src/cil/job-loop';
import { SessionStore } from '../src/sessions/session-store';

const GOAL = 'build the thing and create out.txt';
const U1: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const U2: Usage = { promptTokens: 4, completionTokens: 1, totalTokens: 5 };

const suiteHome = process.env.CODETHON_HOME;
const tempDirs: string[] = [];
let testDir = '';

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-resume-home-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  return home;
}

beforeEach(() => {
  mockState.turns = [];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-resume-'));
  tempDirs.push(testDir);
});

afterEach(() => {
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

function sumUsage(store: SessionStore, sessionId: string): TurnUsage {
  const totals: TurnUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, estimated: false };
  for (const rec of store.loadSession(sessionId)!.records) {
    if (rec.type !== 'usage') continue;
    totals.promptTokens += rec.data.promptTokens as number;
    totals.completionTokens += rec.data.completionTokens as number;
    totals.totalTokens += rec.data.totalTokens as number;
    totals.costUsd += rec.data.costUsd as number;
    if (rec.data.estimated === true) totals.estimated = true;
  }
  return totals;
}

describe('execute resume from stored checkpoint (#78)', () => {
  it('resumes after a mid-loop crash without repeating the verified write step', async () => {
    makeHome();
    const store = new SessionStore('proj-execute-resume');
    const session = store.createSession({ kind: 'run', title: GOAL });
    const options = {
      onCheckpoint: (state: any) =>
        store.appendRecord(session.sessionId, 'checkpoint', { source: 'jobloop', ...state }),
      onUsageRecord: (usage: TurnUsage, iteration: number) =>
        store.appendRecord(session.sessionId, 'usage', { ...usage, iteration }),
      onCompaction: (record: any) => store.appendRecord(session.sessionId, 'compaction', { ...record }),
    };

    // Loop 1: write the file, then "crash" when iteration 1 planning starts.
    mockState.turns = [
      {
        toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } },
        usage: U1,
      },
    ];
    const loop1 = new JobLoop(testDir, 40, false, false, false, {}, options);
    let crashed = false;
    const result1 = await loop1.execute(GOAL, (status) => {
      if (status.phase === 'plan' && status.iteration === 1 && !crashed) {
        crashed = true;
        loop1.cancel('simulated crash');
      }
    });
    expect(result1.success).toBe(false);
    expect(result1.summary).toContain('simulated crash');

    const outPath = path.join(testDir, 'out.txt');
    expect(fs.readFileSync(outPath, 'utf-8')).toBe('hi');
    const mtimeBefore = fs.statSync(outPath).mtimeMs;

    // The stored checkpoint is resumable and carries ledger evidence.
    const checkpoint = JobLoop.findLatestResumableRunSession(store);
    expect(checkpoint).not.toBeNull();
    expect(checkpoint!.sessionId).toBe(session.sessionId);
    expect(checkpoint!.iteration).toBe(1);
    expect(checkpoint!.goal).toBe(GOAL);
    expect(checkpoint!.snapshot?.artifacts.map((a) => a.path)).toContain('out.txt');
    expect(checkpoint!.conversation.map((m) => m.content).join('\n')).toContain('Wrote out.txt');

    // Loop 2: resume; only the verification command remains.
    mockState.turns = [
      {
        toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } },
        usage: U2,
      },
    ];
    const loop2 = new JobLoop(testDir, 40, false, false, false, {}, options);
    const result2 = await loop2.execute(GOAL, undefined, undefined, {
      conversation: checkpoint!.conversation,
      iteration: checkpoint!.iteration,
      snapshot: checkpoint!.snapshot,
      usage: sumUsage(store, session.sessionId),
    });

    expect(result2.success).toBe(true);
    // The write step was NOT repeated: seeded ledger evidence completed the run.
    expect(fs.statSync(outPath).mtimeMs).toBe(mtimeBefore);
    // Usage totals accumulate across the restart (U1 seeded + U2 this segment).
    expect(result2.usage).toMatchObject({ promptTokens: 7, completionTokens: 3, totalTokens: 10, estimated: false });
    expect(sumUsage(store, session.sessionId)).toMatchObject({ promptTokens: 7, completionTokens: 3, totalTokens: 10 });

    // No legacy checkpoint files were written anywhere in the home.
    expect(fs.existsSync(path.join(process.env.CODETHON_HOME!, 'checkpoints'))).toBe(false);

    // Completed sessions are no longer resumable.
    store.updateMeta(session.sessionId, { status: 'completed' });
    expect(JobLoop.loadStoredCheckpoint(store, session.sessionId)).toBeNull();
    expect(JobLoop.findLatestResumableRunSession(store)).toBeNull();
  });
});

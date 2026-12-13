import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  provider: 'ollama' as string,
  model: 'llama3.2' as string,
  responses: [] as string[],
  captured: [] as string[][],
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: mockState.provider,
      apiKey: 'test-key',
      model: mockState.model,
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'mock',
    supportsTools: false,
    getCost: () => 0,
    countTokens: (t: string) => Math.ceil(t.length / 4),
    generate: async (req: { messages: Array<{ content: string }> }) => {
      mockState.captured.push(req.messages.map((m) => m.content));
      return { content: mockState.responses.shift() ?? 'DONE: ok' };
    },
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { JobLoop } from '../src/cil/job-loop';
import { buildExecutionContextSnapshot } from '../src/context/execution-context';
import {
  ContextManager,
  DEFAULT_FALLBACK_CONTEXT_WINDOW,
  estimateMessagesTokens,
  resolveModelWindow,
} from '../src/context/context-manager';

const suiteWindowEnv = process.env.CODETHON_CONTEXT_WINDOW;
let testDir = '';

beforeEach(() => {
  mockState.provider = 'ollama';
  mockState.model = 'llama3.2';
  mockState.responses = [];
  mockState.captured = [];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-context-'));
});

afterEach(() => {
  if (suiteWindowEnv === undefined) delete process.env.CODETHON_CONTEXT_WINDOW;
  else process.env.CODETHON_CONTEXT_WINDOW = suiteWindowEnv;
  if (testDir) fs.rmSync(testDir, { recursive: true, force: true });
});

function bigSeed(): Array<{ role: string; content: string }> {
  const msgs: Array<{ role: string; content: string }> = [
    { role: 'system', content: 'sys' },
    { role: 'user', content: '<USER_GOAL>\nGoal: say hello\n</USER_GOAL>' },
    { role: 'user', content: 'x'.repeat(30000) },
  ];
  for (let i = 0; i < 8; i++) {
    msgs.push({ role: i % 2 === 0 ? 'assistant' : 'user', content: `filler ${i}` });
  }
  return msgs;
}

const totalChars = (contents: string[]): number => contents.reduce((s, c) => s + c.length, 0);

describe('resolveModelWindow', () => {
  it('resolves registry windows', () => {
    expect(resolveModelWindow('openai', 'gpt-4o-mini')).toEqual({
      contextWindow: 128000,
      maxOutputTokens: 16384,
      source: 'registry',
    });
    expect(resolveModelWindow('ollama', 'llama3.2').contextWindow).toBe(8192);
    expect(resolveModelWindow('anthropic', 'claude-sonnet-4-20250514').contextWindow).toBe(200000);
  });

  it('falls back explicitly for unknown models, with env and param overrides', () => {
    delete process.env.CODETHON_CONTEXT_WINDOW;
    expect(resolveModelWindow('openai', 'test-model')).toEqual({
      contextWindow: DEFAULT_FALLBACK_CONTEXT_WINDOW,
      maxOutputTokens: 4096,
      source: 'fallback',
    });

    process.env.CODETHON_CONTEXT_WINDOW = '16384';
    expect(resolveModelWindow('openai', 'test-model').contextWindow).toBe(16384);
    // Explicit param wins over env.
    expect(resolveModelWindow('openai', 'test-model', 9999).contextWindow).toBe(9999);

    process.env.CODETHON_CONTEXT_WINDOW = 'not-a-number';
    expect(resolveModelWindow('openai', 'test-model').contextWindow).toBe(DEFAULT_FALLBACK_CONTEXT_WINDOW);
  });
});

describe('estimateMessagesTokens', () => {
  it('sums the shared chars estimator plus per-message framing', () => {
    expect(estimateMessagesTokens([])).toBe(0);
    expect(estimateMessagesTokens([{ content: 'abcd' }])).toBe(1 + 4);
    expect(estimateMessagesTokens([{ content: '' }, { content: 'abcdefgh' }])).toBe(4 + 2 + 4);
  });
});

describe('ContextManager', () => {
  it('computes usable prompt budget from window minus reserve', () => {
    const small = new ContextManager({ provider: 'ollama', modelId: 'llama3.2', outputReserveTokens: 4000 });
    expect(small.usingFallbackWindow).toBe(false);
    expect(small.usablePromptTokens()).toBe(8192 - 4000);

    const dflt = new ContextManager({ provider: 'ollama', modelId: 'llama3.2' });
    expect(dflt.outputReserveTokens).toBe(4096); // registry maxOutputTokens
    expect(dflt.usablePromptTokens()).toBe(8192 - 4096);
  });

  it('needsCompaction is model-aware where the old 8000-char rule was not', () => {
    const small = new ContextManager({ provider: 'ollama', modelId: 'llama3.2', outputReserveTokens: 4000 });
    expect(small.needsCompaction([{ role: 'user', content: 'x'.repeat(16000) }])).toBe(false);
    expect(small.needsCompaction([{ role: 'user', content: 'x'.repeat(20000) }])).toBe(true);

    const large = new ContextManager({
      provider: 'anthropic',
      modelId: 'claude-sonnet-4-20250514',
      outputReserveTokens: 4000,
    });
    // ~5000 estimated tokens: over the old 8000-char threshold, fine for 200k.
    expect(large.needsCompaction([{ role: 'user', content: 'x'.repeat(20000) }])).toBe(false);
  });

  it('prefers the last reported prompt size (max) and resets it on compaction', () => {
    const manager = new ContextManager({ provider: 'ollama', modelId: 'llama3.2', outputReserveTokens: 4000 });
    const small = [{ role: 'user' as const, content: 'hi' }];
    expect(manager.estimatePromptTokens(small)).toBe(estimateMessagesTokens(small));

    manager.noteReportedUsage({ promptTokens: 99999, completionTokens: 1, totalTokens: 100000 });
    expect(manager.estimatePromptTokens(small)).toBe(99999);
    expect(manager.needsCompaction(small)).toBe(true);

    manager.noteCompaction();
    expect(manager.estimatePromptTokens(small)).toBe(estimateMessagesTokens(small));
    expect(manager.needsCompaction(small)).toBe(false);
  });

  it('contextPercent uses the active window and caps at 100', () => {
    const manager = new ContextManager({ provider: 'anthropic', modelId: 'claude-sonnet-4-20250514' });
    expect(manager.contextPercent(100000)).toBe(50);
    expect(manager.contextPercent(999999999)).toBe(100);
    expect(manager.contextPercent(0)).toBe(0);
  });

  it('flags fallback windows for unknown models', () => {
    const manager = new ContextManager({ provider: 'openai', modelId: 'test-model' });
    expect(manager.usingFallbackWindow).toBe(true);
    expect(manager.window.contextWindow).toBe(DEFAULT_FALLBACK_CONTEXT_WINDOW);
  });
});

describe('JobLoop preflight compaction (#74)', () => {
  it('compacts before the first provider call for an 8192-window model', async () => {
    mockState.provider = 'ollama';
    mockState.model = 'llama3.2'; // registry window 8192, reserve 4000 -> usable 4192
    mockState.responses = ['DONE: hello'];

    const loop = new JobLoop(testDir, 3);
    const result = await loop.execute('say hello', undefined, undefined, {
      conversation: bigSeed() as never[],
      iteration: 0,
    });

    expect(mockState.captured.length).toBeGreaterThan(0);
    // First provider call saw the compacted conversation, not the 30k seed.
    expect(totalChars(mockState.captured[0])).toBeLessThan(8000);
    expect(result.usage).toBeDefined();
  });

  it('does not compact the same conversation for a 200k-window model', async () => {
    mockState.provider = 'anthropic';
    mockState.model = 'claude-sonnet-4-20250514';
    mockState.responses = ['DONE: hello'];

    const loop = new JobLoop(testDir, 3);
    const result = await loop.execute('say hello', undefined, undefined, {
      conversation: bigSeed() as never[],
      iteration: 0,
    });

    expect(mockState.captured.length).toBeGreaterThan(0);
    // Uncompacted: the 30k-char seed reaches the provider intact.
    expect(totalChars(mockState.captured[0])).toBeGreaterThan(20000);
    expect(result.usage).toBeDefined();
  });
});

describe('execution-context snapshot window (#74)', () => {
  it('computes contextPercent against the configured model window', async () => {
    mockState.provider = 'ollama';
    mockState.model = 'llama3.2';

    const snapshot = await buildExecutionContextSnapshot('say hello', testDir);

    expect(snapshot.contextWindow).toBe(8192);
    expect(snapshot.contextPercent).toBe(Math.min(100, Math.round((snapshot.tokenEstimate / 8192) * 100)));
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  turns: [] as Array<Array<{ type: string; text?: string; toolCallId?: string; toolName?: string; input?: unknown }>>,
  requests: [] as Array<{ messages: unknown[]; tools?: Array<{ name: string }> }>,
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'gpt-4o',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'openai',
    supportsTools: true,
    streamEvents: async function* (req: { messages: unknown[]; tools?: Array<{ name: string }> }) {
      mockState.requests.push(req);
      const turn = mockState.turns.shift() || [];
      for (const event of turn) yield event;
      yield { type: 'finish', finishReason: 'stop', usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } };
    },
    generate: async () => ({ content: 'unused' }),
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { JobLoop } from '../src/cil/job-loop';

let testDir: string;

beforeAll(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-native-'));
});

afterAll(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

beforeEach(() => {
  mockState.turns = [];
  mockState.requests = [];
});

describe('JobLoop native tool-calling', () => {
  it('executes provider-native tool calls and returns canonical tool results', async () => {
    mockState.turns = [
      [
        {
          type: 'tool-call',
          toolCallId: 'c1',
          toolName: 'write_file',
          input: { path: 'native.txt', content: 'hello native' },
        },
      ],
    ];
    const loop = new JobLoop(testDir, 5);
    const result = await loop.execute('make a txt file named native.txt');

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(testDir, 'native.txt'), 'utf-8')).toBe('hello native');

    // Tools were offered to the provider by name.
    const toolNames = (mockState.requests[0].tools || []).map((t) => t.name);
    expect(toolNames).toContain('write_file');
    expect(toolNames).toContain('run_command');
  });

  it('feeds invalid-argument errors back as tool results so the model can self-repair', async () => {
    mockState.turns = [
      [{ type: 'tool-call', toolCallId: 'c1', toolName: 'write_file', input: {} }],
      [
        {
          type: 'tool-call',
          toolCallId: 'c2',
          toolName: 'write_file',
          input: { path: 'fixed.txt', content: 'fixed content' },
        },
      ],
    ];
    const loop = new JobLoop(testDir, 5);
    const result = await loop.execute('make a txt file named fixed.txt');

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(testDir, 'fixed.txt'), 'utf-8')).toBe('fixed content');

    // Second request must carry the first call's error as a canonical tool result.
    const secondMessages = mockState.requests[1].messages as Array<{
      role: string;
      content: string;
      toolCallId?: string;
    }>;
    const toolMsg = secondMessages.find((m) => m.role === 'tool');
    expect(toolMsg?.toolCallId).toBe('c1');
    expect(toolMsg?.content).toContain('Error:');
  });
});

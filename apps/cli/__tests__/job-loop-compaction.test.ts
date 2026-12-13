import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/config', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'test-model',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    generate: async () => ({ content: 'DONE: unused in compaction tests' }),
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { JobLoop } from '../src/cil/job-loop';

let testDir: string;

beforeAll(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-compaction-'));
});

afterAll(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

function fillerMessages(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? 'assistant' as const : 'user' as const,
    content: `filler message ${i} ${'x'.repeat(40)}`,
  }));
}

describe('JobLoop.compactContext', () => {
  it('preserves the <USER_GOAL> goal and summarises wrapped tool results', () => {
    const loop = new JobLoop(testDir, 5) as any;
    loop.goal = 'build the thing';
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '<USER_GOAL>\nGoal: build the thing\n\nExamine what exists, then build and verify.\n</USER_GOAL>' },
      { role: 'user', content: '<TOOL_RESULT>\nTOOL_ERROR: {"id":"1","tool":"write_file","output":"","elapsed":0,"error":"disk full"}\n</TOOL_RESULT>' },
      { role: 'user', content: '<TOOL_RESULT>\nTOOL_RESULT: {"id":"2","tool":"read_file","output":"hello","elapsed":0}\n</TOOL_RESULT>' },
      ...fillerMessages(24),
    ];

    loop.compactContext();

    const contents = (loop.conversation as Array<{ role: string; content: string }>).map(m => m.content);
    expect(contents[0]).toContain('system prompt');
    expect(contents.some(c => c.includes('Goal: build the thing'))).toBe(true);
    const summary = contents.find(c => c.startsWith('[Context compacted'));
    expect(summary).toBeDefined();
    expect(summary).toContain('write_file failed: disk full');
    expect(summary).toContain('read_file ok');
  });

  it('falls back to the stored goal when no goal message survives', () => {
    const loop = new JobLoop(testDir, 5) as any;
    loop.goal = 'ship the release';
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      ...fillerMessages(26),
    ];

    loop.compactContext();

    const contents = (loop.conversation as Array<{ role: string; content: string }>).map(m => m.content);
    expect(contents.some(c => c.includes('<USER_GOAL>') && c.includes('Goal: ship the release'))).toBe(true);
  });

  it('does not compact short conversations', () => {
    const loop = new JobLoop(testDir, 5) as any;
    loop.goal = 'small goal';
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '<USER_GOAL>\nGoal: small goal\n</USER_GOAL>' },
    ];
    const before = [...loop.conversation];
    loop.compactContext();
    expect(loop.conversation).toEqual(before);
  });
});

import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('../src/utils/config', async (importOriginal) => {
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
import { SessionStore } from '../src/sessions/session-store';

let testDir: string;

beforeAll(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-compaction-'));
});

afterAll(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

function fillerMessages(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    role: i % 2 === 0 ? ('assistant' as const) : ('user' as const),
    content: `filler message ${i} ${'x'.repeat(40)}`,
  }));
}

describe('JobLoop.compactContext', () => {
  it('preserves the <USER_GOAL> goal and summarises wrapped tool results', async () => {
    const loop = new JobLoop(testDir, 5) as any;
    loop.goal = 'build the thing';
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      {
        role: 'user',
        content: '<USER_GOAL>\nGoal: build the thing\n\nExamine what exists, then build and verify.\n</USER_GOAL>',
      },
      {
        role: 'user',
        content:
          '<TOOL_RESULT>\nTOOL_ERROR: {"id":"1","tool":"write_file","output":"","elapsed":0,"error":"disk full"}\n</TOOL_RESULT>',
      },
      {
        role: 'user',
        content:
          '<TOOL_RESULT>\nTOOL_RESULT: {"id":"2","tool":"read_file","output":"hello","elapsed":0}\n</TOOL_RESULT>',
      },
      ...fillerMessages(24),
    ];

    await loop.compactContext();

    const contents = (loop.conversation as Array<{ role: string; content: string }>).map((m) => m.content);
    expect(contents[0]).toContain('system prompt');
    expect(contents.some((c) => c.includes('Goal: build the thing'))).toBe(true);
    const summary = contents.find((c) => c.startsWith('[Context compacted'));
    expect(summary).toBeDefined();
    expect(summary).toContain('write_file failed: disk full');
    expect(summary).toContain('read_file ok');
  });

  it('falls back to the stored goal when no goal message survives', async () => {
    const loop = new JobLoop(testDir, 5) as any;
    loop.goal = 'ship the release';
    loop.conversation = [{ role: 'system', content: 'system prompt' }, ...fillerMessages(26)];

    await loop.compactContext();

    const contents = (loop.conversation as Array<{ role: string; content: string }>).map((m) => m.content);
    expect(contents.some((c) => c.includes('<USER_GOAL>') && c.includes('Goal: ship the release'))).toBe(true);
  });

  it('does not compact short conversations', async () => {
    const loop = new JobLoop(testDir, 5) as any;
    loop.goal = 'small goal';
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '<USER_GOAL>\nGoal: small goal\n</USER_GOAL>' },
    ];
    const before = [...loop.conversation];
    await loop.compactContext();
    expect(loop.conversation).toEqual(before);
  });
});

describe('JobLoop preserving compaction (#75)', () => {
  it('builds a structured summary from typed calls, ledger evidence, and live todos', async () => {
    const captured: any[] = [];
    const loop = new JobLoop(testDir, 5, false, false, false, {}, { onCompaction: (r) => captured.push(r) }) as any;
    loop.goal = 'build the thing and create out.txt';
    const ledger = loop.executionLedger();
    ledger.recordResult({ id: '1', tool: 'write_file', output: 'Wrote out.txt (3 bytes)' } as any);
    ledger.recordResult(
      { id: '2', tool: 'run_command', output: '', error: 'npm ERR! missing script: build' } as any,
      'npm run build',
    );
    (loop.executor as any).todos = [
      { content: 'write the thing', status: 'completed' },
      { content: 'verify the build', status: 'pending' },
    ];
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '<USER_GOAL>\nGoal: build the thing and create out.txt\n</USER_GOAL>' },
      {
        role: 'assistant',
        content: 'Writing the output file now.',
        toolCalls: [{ toolCallId: 'c1', toolName: 'write_file', input: { path: 'out.txt', content: 'hi' } }],
      },
      { role: 'tool', content: 'Wrote out.txt (3 bytes)', toolCallId: 'c1', toolName: 'write_file' },
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ toolCallId: 'c2', toolName: 'run_command', input: { command: 'npm run build' } }],
      },
      {
        role: 'tool',
        content: 'Error: npm ERR! missing script: build\nstack trace',
        toolCallId: 'c2',
        toolName: 'run_command',
      },
      { role: 'assistant', content: 'The build script is missing; checking package.json next.' },
      ...fillerMessages(12),
    ];

    await loop.compactContext(true);

    const contents = (loop.conversation as Array<{ role: string; content: string }>).map((m) => m.content);
    const summary = contents.find((c) => c.startsWith('[Context compacted'));
    expect(summary).toBeDefined();
    expect(summary).toContain('Goal: build the thing and create out.txt');
    expect(summary).toContain('Files written:');
    expect(summary).toContain('out.txt');
    expect(summary).toContain('Verification:');
    expect(summary).toContain('npm run build');
    expect(summary).toContain('FAILED');
    expect(summary).toContain('- [x] write the thing');
    expect(summary).toContain('- [ ] verify the build');
    expect(summary).not.toContain('TOOL_CALL');

    expect(captured).toHaveLength(1);
    expect(captured[0].filesWritten).toContain('out.txt');
    expect(captured[0].verificationCommands).toEqual([{ command: 'npm run build', success: false }]);
    expect(captured[0].failedTools).toEqual(expect.arrayContaining([expect.objectContaining({ tool: 'run_command' })]));
    expect(captured[0].todos).toContain('- [ ] verify the build');
    expect(captured[0].droppedMessages).toBeGreaterThan(0);
  });

  it('preserves the goal verbatim across three successive compactions', async () => {
    const loop = new JobLoop(testDir, 5) as any;
    loop.goal = 'ship the thing';
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      {
        role: 'user',
        content: '<USER_GOAL>\nGoal: ship the thing\n\nExamine what exists, then build and verify.\n</USER_GOAL>',
      },
      ...fillerMessages(20),
    ];

    for (let i = 0; i < 3; i++) {
      await loop.compactContext(true);
      const contents = (loop.conversation as Array<{ role: string; content: string }>).map((m) => m.content);
      expect(contents.some((c) => c.includes('<USER_GOAL>') && c.includes('Goal: ship the thing'))).toBe(true);
      const summary = contents.find((c) => c.startsWith('[Context compacted'));
      expect(summary).toContain('Goal: ship the thing');
    }
  });

  it('injects a refreshed context block naming files changed on disk after compaction', async () => {
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-compact-refresh-'));
    try {
      const init = spawnSync('git', ['init', '-q'], { cwd: repo, encoding: 'utf-8' });
      if (init.status !== 0) return; // git unavailable here: nothing to refresh against
      fs.writeFileSync(path.join(repo, 'before.txt'), 'before');

      const loop = new JobLoop(repo, 5) as any;
      loop.goal = 'refresh test';
      loop.conversation = [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: '<USER_GOAL>\nGoal: refresh test\n</USER_GOAL>' },
        ...fillerMessages(14),
      ];

      await loop.compactContext(true);
      let contents = (loop.conversation as Array<{ role: string; content: string }>).map((m) => m.content);
      expect(contents.some((c) => c.includes('<REFRESHED_CONTEXT>') && c.includes('before.txt'))).toBe(true);

      fs.writeFileSync(path.join(repo, 'after.txt'), 'after');
      loop.conversation.push(...fillerMessages(6));
      await loop.compactContext(true);
      contents = (loop.conversation as Array<{ role: string; content: string }>).map((m) => m.content);
      const refreshed = contents.filter((c) => c.includes('<REFRESHED_CONTEXT>'));
      expect(refreshed.some((c) => c.includes('after.txt'))).toBe(true);
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });

  it('persists the compaction record as a session-store event via onCompaction', async () => {
    const store = new SessionStore('proj-compaction-event');
    const session = store.createSession({ kind: 'run', title: 'compaction event test' });
    const loop = new JobLoop(
      testDir,
      5,
      false,
      false,
      false,
      {},
      {
        onCompaction: (record) => store.appendRecord(session.sessionId, 'compaction', { ...record }),
      },
    ) as any;
    loop.goal = 'persist compaction';
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '<USER_GOAL>\nGoal: persist compaction\n</USER_GOAL>' },
      ...fillerMessages(12),
    ];

    await loop.compactContext(true);

    const loaded = store.loadSession(session.sessionId)!;
    const rec = loaded.records.at(-1);
    expect(rec?.type).toBe('compaction');
    expect(rec?.data.goal).toBe('persist compaction');
    expect(typeof rec?.data.summary).toBe('string');
    expect(rec?.data.droppedMessages).toBeGreaterThan(0);
  });
});

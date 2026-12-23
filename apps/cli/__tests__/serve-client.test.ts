import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = { content?: string; usage?: Usage; toolCall?: { id: string; tool: string; args: Record<string, unknown> } };

const mockState = vi.hoisted(() => ({ turns: [] as Turn[], captured: [] as string[][] }));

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

import fs from 'fs';
import os from 'os';
import path from 'path';
import { startServer } from '../src/server';
import { createClient } from '../src/client';

/**
 * JS client SDK (#203): createClient(baseUrl).run.execute(goal)
 * starts a run; run.subscribe(runId, onEvent) streams SSE events.
 */

describe('serve client SDK (#203)', () => {
  let server: any;
  let port: number;
  let workDir: string;
  let previousCwd: string;

  beforeAll(async () => {
    previousCwd = process.cwd();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-serve-client-'));
    process.chdir(workDir);
    const result = await startServer(0);
    server = result.server;
    port = result.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    process.chdir(previousCwd);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

  beforeEach(() => {
    mockState.turns = baseTurns();
  });

  const baseTurns = (file = 'out.txt') => [
    { toolCall: { id: '1', tool: 'write_file', args: { path: file, content: 'hi' } }, usage: U },
    { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    { content: 'DONE: created', usage: U },
  ];

  it('run.execute starts a run and returns runId', async () => {
    mockState.turns = baseTurns();
    const client = createClient(`http://127.0.0.1:${port}`);
    const result = await client.run.execute('create out.txt');
    expect(result.runId).toBeDefined();
    expect(result.status).toBe('running');
  });

  it('run.subscribe streams events and receives result', async () => {
    mockState.turns = baseTurns('client-out2.txt');
    const client = createClient(`http://127.0.0.1:${port}`);
    const started = await client.run.execute('create client-out2.txt');
    const events: any[] = [];
    const resultPromise = client.run.subscribe(started.runId, (e) => events.push(e));
    await resultPromise;
    expect(events.length).toBeGreaterThan(0);
    expect(events.some((e) => e.type === 'result')).toBe(true);
  });

  it('run.get returns run status', async () => {
    mockState.turns = baseTurns('client-out3.txt');
    const client = createClient(`http://127.0.0.1:${port}`);
    const started = await client.run.execute('create client-out3.txt');
    // Poll for completion
    let status = '';
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const sj = await client.run.get(started.runId);
      status = sj.status;
      if (status === 'completed' || status === 'failed') break;
    }
    expect(status).toBe('completed');
  });

  it('run.list returns all runs', async () => {
    mockState.turns = baseTurns('list-out.txt');
    const client = createClient(`http://127.0.0.1:${port}`);
    await client.run.execute('create list-out.txt');
    const list = await client.run.list();
    expect(list.runs.length).toBeGreaterThan(0);
    expect(list.count).toBe(list.runs.length);
  });

  it('run.cancel stops a run', async () => {
    mockState.turns = baseTurns('cancel-out.txt');
    const client = createClient(`http://127.0.0.1:${port}`);
    const started = await client.run.execute('create cancel-out.txt');
    const cancelled = await client.run.cancel(started.runId);
    expect(cancelled.ok).toBe(true);
  });
});

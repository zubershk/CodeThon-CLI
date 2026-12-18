import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = { content?: string; usage?: Usage; toolCall?: { id: string; tool: string; args: Record<string, unknown> } };

const mockState = vi.hoisted(() => ({ turns: [] as Turn[], captured: [] as string[][] }));
const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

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

/**
 * Standalone HTTP server (#203): /health, GET/POST /execute with
 * SSE event stream. Tests spin a real server on an ephemeral port.
 */

describe('serve server (#203)', () => {
  let server: any;
  let port: number;
  let workDir: string;
  let previousCwd: string;

  beforeAll(async () => {
    // The server runs goals against process.cwd(); keep its tool writes
    // (out.txt, ...) inside a temp dir instead of the repo.
    previousCwd = process.cwd();
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-serve-'));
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

  it('health endpoint', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/health`);
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
  });

  it('GET /execute streams SSE events and ends with a result', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
      { content: 'DONE: out.txt created', usage: U },
    ];
    const res = await fetch(`http://127.0.0.1:${port}/execute?goal=${encodeURIComponent('create out.txt')}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const text = await res.text();
    const events = text.split('\n\n').filter((l) => l.startsWith('data: '));
    expect(events.length).toBeGreaterThan(1);
    const last = JSON.parse(events[events.length - 1].slice('data: '.length));
    expect(last.type).toBe('result');
    expect(last.success).toBe(true);
  });

  it('POST /execute accepts a JSON goal', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'post.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
      { content: 'DONE: post.txt created', usage: U },
    ];
    const res = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'create post.txt' }),
    });
    expect(res.status).toBe(200);
    const text = await res.text();
    const events = text.split('\n\n').filter((l) => l.startsWith('data: '));
    const last = JSON.parse(events[events.length - 1].slice('data: '.length));
    expect(last.success).toBe(true);
  });

  it('unknown route returns 404', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(res.status).toBe(404);
  });
});

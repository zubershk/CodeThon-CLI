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
import { canonicalProjectKey } from '../src/utils/config';
import { SessionStore } from '../src/sessions/session-store';

/**
 * Standalone HTTP server (#203): /health, POST /execute (run-based),
 * GET /events/:runId (SSE), GET /runs/:runId. Tests spin a real server
 * on an ephemeral port.
 */

describe('serve server (#203)', () => {
  let server: any;
  let port: number;
  let workDir: string;
  let previousCwd: string;

  beforeAll(async () => {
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

  it('POST /execute starts a run and returns runId', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
      { content: 'DONE: out.txt created', usage: U },
    ];
    const res = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'create out.txt' }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string; status: string };
    expect(body.runId).toBeDefined();
    expect(body.status).toBe('running');

    // Poll for completion
    let status = '';
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const s = await fetch(`http://127.0.0.1:${port}/runs/${body.runId}`);
      const sj = (await s.json()) as { status: string };
      status = sj.status;
      if (status === 'completed' || status === 'failed') break;
    }
    expect(status).toBe('completed');
  });

  it('POST /execute maps an unsuccessful result to failed, not completed', async () => {
    mockState.turns = [{ content: 'still working', usage: U }];
    const res = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'never finishes', maxIterations: 1 }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runId: string };

    let status = '';
    let success: boolean | undefined;
    for (let i = 0; i < 50; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const s = await fetch(`http://127.0.0.1:${port}/runs/${body.runId}`);
      const sj = (await s.json()) as { status: string; result?: { success: boolean } };
      status = sj.status;
      success = sj.result?.success;
      if (status === 'completed' || status === 'failed' || status === 'cancelled') break;
    }
    expect(status).toBe('failed');
    expect(success).toBe(false);
  });

  it('POST /execute rejects a malformed resume request', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'resume please', resume: { sessionId: 42 } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('resume.sessionId');
  });

  it('POST /execute rejects malformed execution options', async () => {
    const before = (await (await fetch(`http://127.0.0.1:${port}/runs`)).json()) as { count: number };
    const res = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'bad options', modelOverride: { provider: 'openai' } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('modelOverride');
    const after = (await (await fetch(`http://127.0.0.1:${port}/runs`)).json()) as { count: number };
    expect(after.count).toBe(before.count);
  });

  it('POST /execute returns 404 for an unknown resume session', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'resume please', resume: { sessionId: 'no-such-session' } }),
    });
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: string }).error).toContain('No resumable checkpoint');
  });

  it('POST /execute resumes a stored checkpoint when goal is omitted', async () => {
    const previousHome = process.env.CODETHON_HOME;
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-serve-resume-home-'));
    process.env.CODETHON_HOME = home;
    try {
      const store = new SessionStore(canonicalProjectKey(process.cwd()));
      const meta = store.createSession({ kind: 'run', title: 'resume me' });
      store.appendRecord(meta.sessionId, 'checkpoint', {
        source: 'jobloop',
        conversation: [{ role: 'user', content: 'previous work' }],
        iteration: 1,
        goal: 'create resumed.txt and verify it',
        projectContext: '',
        startTime: Date.now(),
        snapshot: {
          artifacts: [{ path: 'resumed.txt', bytes: 6, dryRun: false }],
          checks: [],
          errors: [],
          toolCount: 1,
        },
      });

      mockState.turns = [
        { toolCall: { id: 'r1', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
        { content: 'DONE: resumed goal', usage: U },
      ];
      const res = await fetch(`http://127.0.0.1:${port}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resume: { sessionId: meta.sessionId } }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { runId: string; status: string };
      expect(body.status).toBe('running');

      let status = '';
      let goal = '';
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const s = await fetch(`http://127.0.0.1:${port}/runs/${body.runId}`);
        const sj = (await s.json()) as { status: string; goal: string };
        status = sj.status;
        goal = sj.goal;
        if (status === 'completed' || status === 'failed') break;
      }
      expect(goal).toBe('create resumed.txt and verify it');
      expect(status).toBe('completed');
      expect(mockState.captured.flat().join('\n')).toContain('previous work');

      // resume:{} with no goal finds the latest resumable checkpoint.
      mockState.turns = [
        { toolCall: { id: 'r2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
        { content: 'DONE: resumed goal again', usage: U },
      ];
      const latestRes = await fetch(`http://127.0.0.1:${port}/execute`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ resume: {} }),
      });
      expect(latestRes.status).toBe(200);
      const latestBody = (await latestRes.json()) as { runId: string };
      let latestStatus = '';
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 100));
        const s = await fetch(`http://127.0.0.1:${port}/runs/${latestBody.runId}`);
        const sj = (await s.json()) as { status: string; goal: string };
        latestStatus = sj.status;
        expect(sj.goal).toBe('create resumed.txt and verify it');
        if (latestStatus === 'completed' || latestStatus === 'failed') break;
      }
      expect(latestStatus).toBe('completed');
    } finally {
      if (previousHome === undefined) delete process.env.CODETHON_HOME;
      else process.env.CODETHON_HOME = previousHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('GET /events/:runId streams SSE events', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'sse.txt', content: 'hi' } }, usage: U },
      { content: 'DONE: sse.txt created', usage: U },
    ];
    const post = await fetch(`http://127.0.0.1:${port}/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'create sse.txt' }),
    });
    const { runId } = (await post.json()) as { runId: string };

    // Wait a moment for the run to start producing events
    await new Promise((r) => setTimeout(r, 500));

    const res = await fetch(`http://127.0.0.1:${port}/events/${runId}`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body?.getReader();
    expect(reader).toBeDefined();
    if (reader) {
      const decoder = new TextDecoder();
      let received = '';
      // Read a chunk with a timeout so we don't hang on the open SSE stream.
      const timeout = setTimeout(() => reader.cancel(), 1500);
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          received += decoder.decode(value, { stream: true });
        }
      } finally {
        clearTimeout(timeout);
        reader.releaseLock();
      }
      const events = received.split('\n\n').filter((l) => l.startsWith('data: '));
      expect(events.length).toBeGreaterThan(0);
    }
  });

  it('GET /runs lists all runs', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/runs`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { runs: Array<{ id: string; goal: string; status: string }>; count: number };
    expect(body.runs).toBeDefined();
    expect(typeof body.count).toBe('number');
  });

  it('unknown route returns 404', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/nope`);
    expect(res.status).toBe(404);
  });
});

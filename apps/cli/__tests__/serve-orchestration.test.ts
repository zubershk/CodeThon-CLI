import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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
    streamEvents: async function* () {
      yield { type: 'text', text: 'DONE: mock' };
      yield { type: 'finish', finishReason: 'stop', usage: undefined };
    },
    generate: async () => ({ content: 'unused' }),
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { expectTypeOf } from 'vitest';
import { startServer } from '../src/server';
import { createClient, type Client, type ExecuteEvent } from '../src/client';
import type { OrchestratedAgentState, OrchestratedAgentStatus, RegisterResult } from '../src/cil/agent-orchestrator';

/**
 * Type-level contract (checked by `tsc -p tsconfig.test.json`, which the
 * repo's typecheck gate includes): the SDK seam is typed, not `any`.
 */
describe('SDK type contract', () => {
  it('agents and execute surfaces carry real types instead of any', () => {
    expectTypeOf<Awaited<ReturnType<Client['agents']['create']>>>().toEqualTypeOf<RegisterResult>();
    expectTypeOf<Awaited<ReturnType<Client['agents']['get']>>>().toEqualTypeOf<OrchestratedAgentState>();
    expectTypeOf<Awaited<ReturnType<Client['agents']['list']>>>().toEqualTypeOf<{
      agents: OrchestratedAgentState[];
    }>();
    type CancelResult = Awaited<ReturnType<Client['agents']['cancel']>>;
    expectTypeOf<CancelResult>().toEqualTypeOf<
      { ok: true; status: OrchestratedAgentStatus } | { ok: false; error: string }
    >();
    expectTypeOf<Awaited<ReturnType<Client['blackboard']['set']>>>().toEqualTypeOf<
      { ok: true } | { ok: false; error: string }
    >();
  });

  it('execute events narrow by type and are never any', () => {
    const event = {} as ExecuteEvent;
    expectTypeOf(event).not.toBeAny();
    if (event.type === 'token') {
      expectTypeOf(event.text).toEqualTypeOf<string>();
    }
    if (event.type === 'result') {
      expectTypeOf(event.success).toEqualTypeOf<boolean>();
    }
    if (event.type === 'status') {
      expectTypeOf(event.phase).toEqualTypeOf<'plan' | 'thinking' | 'tool_call' | 'tool_result' | 'done'>();
    }
  });
});

/**
 * Orchestration over HTTP (#221): agents + blackboard endpoints and the
 * SSE lifecycle stream, exercised through the SDK. Agents here always
 * have an unregistered dependency, so they stay pending and never call
 * the model — fully deterministic.
 */

describe('orchestration API + SDK (#221)', () => {
  let server: any;
  let port: number;

  beforeAll(async () => {
    const result = await startServer(0);
    server = result.server;
    port = result.port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const base = () => `http://127.0.0.1:${port}`;

  it('registers, lists, and fetches agents over HTTP', async () => {
    const post = await fetch(`${base()}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'api-child', prompt: 'do work', dependsOn: ['ghost'] }),
    });
    expect(post.status).toBe(200);
    const created = (await post.json()) as any;
    expect(created.ok).toBe(true);
    expect(created.status).toBe('pending');

    const list = (await (await fetch(`${base()}/agents`)).json()) as any;
    expect(list.agents.map((a: any) => a.name)).toContain('api-child');

    const one = await fetch(`${base()}/agents/api-child`);
    expect(one.status).toBe(200);
    expect(((await one.json()) as any).dependsOn).toEqual(['ghost']);

    const missing = await fetch(`${base()}/agents/nope`);
    expect(missing.status).toBe(404);

    const dup = await fetch(`${base()}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'api-child', prompt: 'again' }),
    });
    expect(dup.status).toBe(400);
  });

  it('messages queue for a pending agent and unknown agents are rejected', async () => {
    const queued = await fetch(`${base()}/agents/api-child/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'status?' }),
    });
    const queuedBody = (await queued.json()) as any;
    expect(queuedBody.ok).toBe(true);
    expect(queuedBody.delivered).toBe(false);

    const unknown = await fetch(`${base()}/agents/nobody/message`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(((await unknown.json()) as any).ok).toBe(false);
  });

  it('cancels a pending agent over HTTP; finished or unknown agents are refused', async () => {
    const created = await fetch(`${base()}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'cancel-child', prompt: 'do work', dependsOn: ['ghost'] }),
    });
    expect(created.status).toBe(200);

    const res = await fetch(`${base()}/agents/cancel-child/cancel`, { method: 'POST' });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ ok: true, status: 'cancelled' });

    const one = (await (await fetch(`${base()}/agents/cancel-child`)).json()) as any;
    expect(one.status).toBe('cancelled');

    const again = await fetch(`${base()}/agents/cancel-child/cancel`, { method: 'POST' });
    expect(again.status).toBe(400);
    expect(((await again.json()) as any).ok).toBe(false);

    const unknown = await fetch(`${base()}/agents/nobody/cancel`, { method: 'POST' });
    expect(unknown.status).toBe(400);
    expect(((await unknown.json()) as any).ok).toBe(false);
  });

  it('blackboard round-trips over HTTP', async () => {
    const set = await fetch(`${base()}/blackboard`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: 'schema', value: 'users(id,email)' }),
    });
    expect(((await set.json()) as any).ok).toBe(true);
    const all = (await (await fetch(`${base()}/blackboard`)).json()) as any;
    expect(all.notes.schema).toBe('users(id,email)');
  });

  it('SDK exposes agents and blackboard helpers', async () => {
    const client = createClient(base());
    const created = await client.agents.create({ name: 'sdk-child', prompt: 'x', dependsOn: ['ghost'] });
    expect(created).toMatchObject({ ok: true, status: 'pending' });
    const listed = await client.agents.list();
    expect(listed.agents.map((a: any) => a.name)).toContain('sdk-child');
    const one = await client.agents.get('sdk-child');
    expect(one.name).toBe('sdk-child');
    const msg = await client.agents.message('sdk-child', 'hello');
    expect(msg).toMatchObject({ ok: true, delivered: false });
    const cancelled = await client.agents.cancel('sdk-child');
    expect(cancelled).toMatchObject({ ok: true, status: 'cancelled' });
    const bb = await client.blackboard.set('k', 'v');
    expect(bb.ok).toBe(true);
    expect((await client.blackboard.list()).notes.k).toBe('v');
  });

  it('SSE /events streams lifecycle events', async () => {
    const controller = new AbortController();
    const res = await fetch(`${base()}/events`, { signal: controller.signal });
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    const reader = res.body!.getReader();
    await fetch(`${base()}/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'sse-child', prompt: 'x', dependsOn: ['ghost'] }),
    });
    const decoder = new TextDecoder();
    let text = '';
    const deadline = Date.now() + 5000;
    while (!text.includes('registered') && Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    controller.abort();
    expect(text).toContain('registered');
    expect(text).toContain('sse-child');
  }, 20_000);
});

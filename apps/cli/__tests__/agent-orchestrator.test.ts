import { describe, expect, it } from 'vitest';
import { AgentOrchestrator, type OrchestratedAgentSpec, type OrchestratorEvent } from '../src/cil/agent-orchestrator';

/**
 * Supervisor core (#219): named agents with dependency ordering, a
 * concurrency cap, dependency summaries injected into dependents, and
 * validation (duplicates, self/cyclic deps). Launches are faked so
 * scheduling is deterministic.
 */

interface Harness {
  orch: AgentOrchestrator;
  launched: Array<{ spec: OrchestratedAgentSpec; deps: Array<{ name: string; status: string; summary: string }> }>;
  events: OrchestratorEvent[];
  resolve(name: string, result?: Record<string, unknown>): void;
  reject(name: string, err: Error): void;
}

function harness(maxConcurrent = 2, onCancel?: (name: string) => void): Harness {
  const launched: Harness['launched'] = [];
  const events: OrchestratorEvent[] = [];
  const resolvers = new Map<string, { resolve: (r: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  const orch = new AgentOrchestrator({
    maxConcurrent,
    cancel: onCancel,
    onEvent: (e) => events.push(e),
    launch: (spec, deps) =>
      new Promise((resolve, rejectLaunch) => {
        launched.push({ spec, deps });
        resolvers.set(spec.name, { resolve, reject: rejectLaunch });
      }),
  });
  return {
    orch,
    launched,
    events,
    resolve: (name, result = { success: true, summary: `${name} done` }) => {
      const r = resolvers.get(name);
      if (!r) throw new Error(`no pending launch for ${name}`);
      r.resolve(result);
    },
    reject: (name, err) => {
      const r = resolvers.get(name);
      if (!r) throw new Error(`no pending launch for ${name}`);
      r.reject(err);
    },
  };
}

/** Let the promise microtasks (launch .then chains) settle. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('AgentOrchestrator (#219)', () => {
  it('starts a dependency-free agent immediately with a running status', () => {
    const h = harness();
    const reg = h.orch.register({ name: 'explore', prompt: 'map the repo' });
    expect(reg).toMatchObject({ ok: true, name: 'explore', status: 'running' });
    expect(h.launched.map((l) => l.spec.name)).toEqual(['explore']);
    expect(h.orch.get('explore')!.status).toBe('running');
  });

  it('waits for dependencies, then injects their summaries into the dependent prompt', async () => {
    const h = harness();
    h.orch.register({ name: 'a', prompt: 'first' });
    h.orch.register({ name: 'b', prompt: 'second', dependsOn: ['a'] });
    expect(h.launched.map((l) => l.spec.name)).toEqual(['a']);
    h.resolve('a', { success: true, summary: 'a delivered the schema' });
    await settle();
    expect(h.launched.map((l) => l.spec.name)).toEqual(['a', 'b']);
    const bDeps = h.launched[1].deps;
    expect(bDeps).toEqual([{ name: 'a', status: 'completed', summary: 'a delivered the schema' }]);
    expect(h.orch.get('a')!.status).toBe('completed');
  });

  it('starts dependents after a failed dependency too, recording its status', async () => {
    const h = harness();
    h.orch.register({ name: 'a', prompt: 'first' });
    h.orch.register({ name: 'b', prompt: 'second', dependsOn: ['a'] });
    h.resolve('a', { success: false, summary: 'a failed' });
    await settle();
    expect(h.launched.map((l) => l.spec.name)).toEqual(['a', 'b']);
    expect(h.launched[1].deps).toEqual([{ name: 'a', status: 'failed', summary: 'a failed' }]);
    expect(h.orch.get('a')!.status).toBe('failed');
  });

  it('respects the concurrency cap and starts queued work as slots free', async () => {
    const h = harness(1);
    h.orch.register({ name: 'a', prompt: 'a' });
    h.orch.register({ name: 'b', prompt: 'b' });
    expect(h.launched.map((l) => l.spec.name)).toEqual(['a']);
    expect(h.orch.get('b')!.status).toBe('pending');
    h.resolve('a');
    await settle();
    expect(h.launched.map((l) => l.spec.name)).toEqual(['a', 'b']);
  });

  it('supports forward references: a dependent can be registered before its dependency', async () => {
    const h = harness();
    h.orch.register({ name: 'b', prompt: 'second', dependsOn: ['a'] });
    expect(h.launched).toHaveLength(0);
    expect(h.orch.get('b')!.status).toBe('pending');
    h.orch.register({ name: 'a', prompt: 'first' });
    expect(h.launched.map((l) => l.spec.name)).toEqual(['a']);
    h.resolve('a');
    await settle();
    expect(h.launched.map((l) => l.spec.name)).toEqual(['a', 'b']);
  });

  it('rejects duplicates, empty names, and self-dependencies', () => {
    const h = harness();
    expect(h.orch.register({ name: 'a', prompt: 'x' })).toMatchObject({ ok: true });
    expect(h.orch.register({ name: 'a', prompt: 'y' })).toMatchObject({ ok: false });
    expect((h.orch.register({ name: 'a', prompt: 'y' }) as { error: string }).error).toMatch(/exists/i);
    expect(h.orch.register({ name: ' ', prompt: 'x' })).toMatchObject({ ok: false });
    expect(h.orch.register({ name: 's', prompt: 'x', dependsOn: ['s'] })).toMatchObject({ ok: false });
  });

  it('rejects dependency cycles', () => {
    const h = harness();
    h.orch.register({ name: 'b', prompt: 'b', dependsOn: ['a'] });
    const cyclic = h.orch.register({ name: 'a', prompt: 'a', dependsOn: ['b'] });
    expect(cyclic).toMatchObject({ ok: false });
    expect((cyclic as { error: string }).error).toMatch(/cycle/i);
  });

  it('emits lifecycle events: registered → started → completed', async () => {
    const h = harness();
    h.orch.register({ name: 'a', prompt: 'x' });
    h.resolve('a');
    await settle();
    expect(h.events.map((e) => e.kind)).toEqual(['registered', 'started', 'completed']);
  });

  it('cancel(pending) marks it cancelled and unblocks dependents', async () => {
    const h = harness();
    // 'a' waits on an unregistered dependency, so it stays pending.
    h.orch.register({ name: 'a', prompt: 'first', dependsOn: ['root'] });
    h.orch.register({ name: 'b', prompt: 'second', dependsOn: ['a'] });
    expect(h.launched).toHaveLength(0);
    expect(h.orch.cancel('a')).toMatchObject({ ok: true });
    expect(h.orch.get('a')!.status).toBe('cancelled');
    // Dependent starts with the cancelled dependency recorded.
    expect(h.launched.map((l) => l.spec.name)).toEqual(['b']);
    expect(h.launched[0].deps).toEqual([{ name: 'a', status: 'cancelled', summary: expect.any(String) }]);
  });

  it('cancel(running) calls the loop cancel hook and settles as cancelled', async () => {
    const cancelled: string[] = [];
    const h = harness(2, (name) => cancelled.push(name));
    h.orch.register({ name: 'a', prompt: 'first' });
    expect(h.orch.cancel('a')).toMatchObject({ ok: true });
    expect(cancelled).toEqual(['a']);
    h.resolve('a', { success: false, summary: 'aborted' });
    await settle();
    expect(h.orch.get('a')!.status).toBe('cancelled');
  });

  it('a rejected launch after cancel settles as cancelled, keeping the error', async () => {
    const h = harness();
    h.orch.register({ name: 'a', prompt: 'x' });
    expect(h.orch.get('a')!.status).toBe('running');
    expect(h.orch.cancel('a')).toMatchObject({ ok: true });
    h.reject('a', new Error('aborted'));
    await settle();
    expect(h.orch.get('a')!.status).toBe('cancelled');
    expect(h.orch.get('a')!.error).toBe('aborted');
  });

  it('cancel rejects unknown and finished agents', async () => {
    const h = harness();
    expect(h.orch.cancel('nope')).toMatchObject({ ok: false });
    h.orch.register({ name: 'a', prompt: 'x' });
    h.resolve('a');
    await settle();
    expect(h.orch.cancel('a')).toMatchObject({ ok: false });
  });

  it('list() exposes every agent state for status reporting', async () => {
    const h = harness();
    h.orch.register({ name: 'a', prompt: 'x' });
    h.orch.register({ name: 'b', prompt: 'y', dependsOn: ['a'] });
    h.resolve('a');
    await settle();
    const listed = h.orch.list().map((s) => `${s.name}:${s.status}`);
    expect(listed).toEqual(['a:completed', 'b:running']);
  });
});

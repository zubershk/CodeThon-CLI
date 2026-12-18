import { describe, expect, it } from 'vitest';
import { AgentOrchestrator, type OrchestratedAgentSpec } from '../src/cil/agent-orchestrator';

/**
 * Messaging + blackboard (#220): agents exchange queued messages
 * (delivered through the loop's steering injection) and share notes.
 */

interface Harness {
  orch: AgentOrchestrator;
  delivered: Array<{ name: string; text: string }>;
  deliverable: Set<string>;
  resolve(name: string): void;
}

function harness(): Harness {
  const delivered: Harness['delivered'] = [];
  const deliverable = new Set<string>();
  const resolvers = new Map<string, () => void>();
  const orch = new AgentOrchestrator({
    maxConcurrent: 4,
    launch: (spec: OrchestratedAgentSpec) =>
      new Promise((resolve) => {
        resolvers.set(spec.name, () => resolve({ success: true, summary: `${spec.name} done` }));
      }),
    deliver: (name, text) => {
      if (!deliverable.has(name)) return false;
      delivered.push({ name, text });
      return true;
    },
  });
  return {
    orch,
    delivered,
    deliverable,
    resolve: (name) => resolvers.get(name)?.(),
  };
}

describe('AgentOrchestrator messaging + blackboard (#220)', () => {
  it('blackboard stores, reads, lists, and rejects empty keys', () => {
    const h = harness();
    expect(h.orch.blackboardSet('schema', 'users(id, email)')).toEqual({ ok: true });
    expect(h.orch.blackboardGet('schema')).toBe('users(id, email)');
    expect(h.orch.blackboardAll()).toEqual({ schema: 'users(id, email)' });
    expect(h.orch.blackboardSet('', 'x')).toMatchObject({ ok: false });
    expect(h.orch.blackboardSet('k', '')).toMatchObject({ ok: false });
  });

  it('blackboard overwrites and lists every key', () => {
    const h = harness();
    h.orch.blackboardSet('a', '1');
    h.orch.blackboardSet('b', '2');
    h.orch.blackboardSet('a', '3');
    expect(h.orch.blackboardAll()).toEqual({ a: '3', b: '2' });
  });

  it('messages to a running agent deliver in order through the loop', () => {
    const h = harness();
    h.orch.register({ name: 'worker', prompt: 'x' });
    h.deliverable.add('worker');
    expect(h.orch.postMessage('worker', 'first', 'parent')).toEqual({ ok: true, delivered: true });
    expect(h.orch.postMessage('worker', 'second', 'parent')).toEqual({ ok: true, delivered: true });
    expect(h.delivered).toEqual([
      { name: 'worker', text: 'first' },
      { name: 'worker', text: 'second' },
    ]);
  });

  it('messages to a pending agent queue and deliver when it starts', () => {
    const h = harness();
    h.orch.register({ name: 'dep', prompt: 'x' });
    h.orch.register({ name: 'worker', prompt: 'y', dependsOn: ['dep'] });
    const posted = h.orch.postMessage('worker', 'later', 'parent');
    expect(posted).toEqual({ ok: true, delivered: false });
    h.deliverable.add('worker');
    h.resolve('dep');
    return new Promise<void>((resolve) =>
      setTimeout(() => {
        expect(h.delivered).toEqual([{ name: 'worker', text: 'later' }]);
        resolve();
      }, 10),
    );
  });

  it('unknown agents are rejected; messages to finished agents error', async () => {
    const h = harness();
    expect(h.orch.postMessage('nobody', 'x')).toMatchObject({ ok: false });
    h.orch.register({ name: 'worker', prompt: 'x' });
    h.resolve('worker');
    await new Promise((r) => setTimeout(r, 0));
    expect(h.orch.postMessage('worker', 'too late')).toMatchObject({ ok: false });
  });

  it('agent state exposes queued/delivered messages', () => {
    const h = harness();
    h.orch.register({ name: 'worker', prompt: 'x' });
    h.orch.postMessage('worker', 'hello', 'other');
    const state = h.orch.get('worker')!;
    expect(state.messages).toHaveLength(1);
    expect(state.messages[0]).toMatchObject({ from: 'other', text: 'hello', delivered: false });
  });
});

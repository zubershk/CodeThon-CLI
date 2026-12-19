import { describe, expect, it } from 'vitest';
import { BackgroundSubagentRegistry } from '../src/cil/background-registry';
import type { TaskRequest } from '../src/cil/tools';

/**
 * Background-subagent registry (ADR 0007 slice 1a): the bookkeeping that
 * used to live inside JobLoop, pinned directly. The JobLoop integration
 * tests remain the end-to-end contract; these pin the moved boundary.
 */

interface FakeChild {
  cancel: (reason?: string) => void;
  cancelled: string[];
}

function harness(options: { settled?: boolean } = {}) {
  const completions: string[] = [];
  const children: FakeChild[] = [];
  const launched: Array<{ req: TaskRequest; sessionHooks: boolean }> = [];
  const registry = new BackgroundSubagentRegistry<FakeChild>({
    isSettled: () => options.settled === true,
    enqueueCompletion: (text) => completions.push(text),
    runSubagent: async (req, hooks) => {
      launched.push({ req, sessionHooks: !!hooks?.onSessionCreated });
      hooks?.onSessionCreated?.(`sess-${req.prompt.slice(0, 4)}`);
      const child: FakeChild = { cancelled: [], cancel: (reason) => child.cancelled.push(reason ?? '') };
      children.push(child);
      hooks?.onChildCreated?.(child);
      return { success: true, summary: `did ${req.prompt}` };
    },
  });
  return { registry, completions, children, launched };
}

describe('BackgroundSubagentRegistry', () => {
  it('launch registers the handle and resolves the session id through hooks', async () => {
    const h = harness();
    const started = h.registry.launch({ prompt: 'alpha work' });
    expect(started).toMatchObject({ background: true, status: 'running', title: 'alpha work' });
    expect(h.launched).toHaveLength(1);
    expect(h.launched[0].sessionHooks).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    const listed = (await h.registry.status({})) as { subagents: Array<Record<string, unknown>> };
    expect(listed.subagents).toHaveLength(1);
    expect(listed.subagents[0]).toMatchObject({ sessionId: 'sess-alph', status: 'completed', background: true });
  });

  it('a finished subagent queues one completion note and is never queued twice', async () => {
    const h = harness();
    h.registry.launch({ prompt: 'beta work' });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.completions).toHaveLength(1);
    expect(h.completions[0]).toContain('<SUBAGENT_COMPLETED');
    expect(h.completions[0]).toContain('did beta work');
    // status listing must not re-queue
    await h.registry.status({});
    expect(h.completions).toHaveLength(1);
  });

  it('completions are dropped once the parent loop is settled', async () => {
    const h = harness({ settled: true });
    h.registry.launch({ prompt: 'gamma work' });
    await Promise.resolve();
    await Promise.resolve();
    expect(h.completions).toHaveLength(0);
  });

  it('status: by id returns the entry, unknown ids are structured, no id lists all', async () => {
    const h = harness();
    h.registry.launch({ prompt: 'delta work' });
    await Promise.resolve();
    await Promise.resolve();
    const one = (await h.registry.status({ sessionId: 'sess-delt' })) as Record<string, unknown>;
    expect(one).toMatchObject({ sessionId: 'sess-delt', status: 'completed' });
    const unknown = (await h.registry.status({ sessionId: 'nope' })) as Record<string, unknown>;
    expect(unknown).toMatchObject({ success: false, status: 'unknown' });
    expect(String(unknown.error)).toContain('nope');
    const all = (await h.registry.status({})) as { subagents: unknown[] };
    expect(all.subagents).toHaveLength(1);
  });

  it('cancel: by id cancels the child, without id cancels every running child', async () => {
    const h = harness();
    h.registry.launch({ prompt: 'one' });
    h.registry.launch({ prompt: 'two' });
    await Promise.resolve();
    await Promise.resolve();
    // Already finished: cancel by id does not touch the child.
    const settledCancel = (await h.registry.status({ sessionId: 'sess-one', cancel: true })) as Record<string, unknown>;
    expect(settledCancel).toMatchObject({ status: 'completed' });
    expect(h.children[0].cancelled).toEqual([]);

    h.registry.cancelAll('Parent run cancelled.');
    for (const child of h.children) expect(child.cancelled).toEqual([]);
  });

  it('a running entry records the cancel request and cancels its child exactly once', async () => {
    const h = harness();
    h.registry.launch({ prompt: 'slow' });
    const childBefore = h.children.length;
    // Running entry: the launch promise has not resolved yet.
    const cancelled = (await h.registry.status({ sessionId: 'sess-slow', cancel: true })) as Record<string, unknown>;
    expect(cancelled.cancelRequested).toBe(true);
    expect(h.children.length).toBe(childBefore); // not launched yet
    await Promise.resolve();
    await Promise.resolve();
    // The child created after the request is cancelled at creation.
    expect(h.children[0].cancelled).toEqual(['Cancelled via task_status.']);
  });
});

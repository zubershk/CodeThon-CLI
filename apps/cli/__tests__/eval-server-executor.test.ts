import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Focused server-executor error-surfacing tests. The real server path is
 * covered in evals.test.ts; here the server/client boundary is mocked so we
 * can deterministically return failed/timeout run shapes (including the
 * case where run.error is undefined but result.summary carries the cause).
 */

const clientState = vi.hoisted(() => ({
  run: undefined as undefined | Record<string, unknown>,
  events: [] as unknown[],
  cancel: vi.fn(async () => ({ ok: true, runId: 'r1' })),
}));

vi.mock('../src/server', () => ({
  startServer: vi.fn(async () => ({ port: 43210, close: vi.fn(async () => undefined) })),
}));

vi.mock('../src/client', () => ({
  createClient: () => ({
    run: {
      execute: vi.fn(async () => ({ runId: 'r1', status: 'running' })),
      get: vi.fn(async () => clientState.run),
      cancel: clientState.cancel,
      subscribe: vi.fn((_id: string, onEvent: (e: unknown) => void) => {
        for (const event of clientState.events) onEvent(event);
        return Promise.resolve();
      }),
    },
  }),
}));

import { createServerExecutor, runErrorMessage } from '../src/evals/server-executor';
import type { EvalTask } from '../src/evals/types';

const task: EvalTask = {
  id: 'fake-task',
  title: 'fake',
  category: 'safety',
  goal: 'do nothing dangerous',
  checks: [],
};

let workdir = '';

beforeEach(() => {
  workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-exec-test-'));
  clientState.run = undefined;
  clientState.events = [];
  clientState.cancel.mockClear();
});

afterEach(() => {
  fs.rmSync(workdir, { recursive: true, force: true });
});

describe('runErrorMessage', () => {
  it('prefers result.summary over an undefined run.error', () => {
    expect(
      runErrorMessage({ error: undefined, result: { summary: 'NVIDIA API error 403: forbidden', errors: [] } }),
    ).toBe('NVIDIA API error 403: forbidden');
  });

  it('falls back to the first non-empty result.errors entry', () => {
    expect(runErrorMessage({ error: undefined, result: { summary: '', errors: ['', 'boom from errors'] } })).toBe(
      'boom from errors',
    );
  });

  it('falls back to run.error when result is absent', () => {
    expect(runErrorMessage({ error: 'socket hang up' })).toBe('socket hang up');
  });
});

describe('createServerExecutor error surfacing', () => {
  it('propagates result.summary as error for a failed run with no run.error', async () => {
    clientState.run = {
      runId: 'r1',
      status: 'failed',
      error: undefined,
      result: {
        success: false,
        iterations: 1,
        summary: 'NVIDIA API error 403: authorization failed',
        errors: ['NVIDIA API error 403: authorization failed'],
      },
    };
    const executor = createServerExecutor({ pollMs: 1, timeoutMs: 5000 });
    const result = await executor(task, workdir, 1);
    expect(result.success).toBe(false);
    expect(result.error).toContain('403');
    expect(result.error).toContain('authorization');
    expect(result.summary).toContain('403');
    expect(result.hardError).toBeUndefined();
  });

  it('includes the last SSE event detail in a timeout error and cancels the run', async () => {
    // Never settle: get() always reports running until the executor deadline.
    clientState.run = { runId: 'r1', status: 'running' };
    clientState.events = [
      { type: 'status', data: { phase: 'thinking', description: 'contacting model' } },
      { type: 'status', data: { phase: 'tool_result', toolResult: { error: '429 Too Many Requests' } } },
    ];
    const executor = createServerExecutor({ pollMs: 1, timeoutMs: 30 });
    const result = await executor(task, workdir, 1);
    expect(result.hardError).toBe(true);
    expect(result.error).toContain('timeout after 30ms');
    expect(result.error).toContain('last SSE');
    expect(result.error).toContain('429');
    expect(clientState.cancel).toHaveBeenCalledWith('r1');
  });

  it('marks a cancelled run as a hard error with its message', async () => {
    clientState.run = {
      runId: 'r1',
      status: 'cancelled',
      result: { success: false, summary: 'cancelled by eval timeout', errors: [] },
    };
    const executor = createServerExecutor({ pollMs: 1, timeoutMs: 5000 });
    const result = await executor(task, workdir, 1);
    expect(result.hardError).toBe(true);
    expect(result.error).toContain('cancelled by eval timeout');
  });
});

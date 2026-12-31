import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createClient } from '../client';
import { startServer, type ServerHandle } from '../server';
import type { EvalExecutor, ExecutorResult } from './types';

export interface ServerExecutorOptions {
  timeoutMs?: number;
  pollMs?: number;
  /** Override CODETHON_HOME with a throwaway dir (mock/test isolation). Default false: keep the user's real config home so real-model trials find their API key/model. */
  isolatedHome?: boolean;
  /** Optional provider/model override passed through POST /execute → JobLoop. */
  modelOverride?: { provider: string; modelId: string };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Best-effort one-line summary of the last SSE events, used to explain a
 * timeout/hard failure when the run never produced a result or error field.
 */
function lastEventSummary(events: unknown[]): string | undefined {
  for (let i = events.length - 1; i >= 0; i--) {
    const event = events[i] as Record<string, unknown> | undefined;
    if (!event || typeof event !== 'object') continue;
    const data = (event.data ?? {}) as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof event.type === 'string') parts.push(`event=${event.type}`);
    if (typeof data.phase === 'string') parts.push(`phase=${data.phase}`);
    if (typeof data.description === 'string' && data.description.trim()) {
      parts.push(data.description.trim().slice(0, 200));
    }
    if (typeof data.error === 'string' && data.error.trim()) {
      parts.push(`error=${data.error.trim().slice(0, 200)}`);
    }
    const toolResult = data.toolResult as Record<string, unknown> | undefined;
    if (toolResult && typeof toolResult.error === 'string' && toolResult.error.trim()) {
      parts.push(`toolError=${toolResult.error.trim().slice(0, 200)}`);
    }
    if (parts.length) return parts.join(' ');
  }
  return undefined;
}

/**
 * Extract the real failure message from a settled run. The JobLoop usually
 * stores the user-facing failure in `result.summary`/`result.errors` while
 * `run.error` stays undefined (it is only set when execute() rejects), so
 * prefer the result fields and fall back to the run-level error.
 */
export function runErrorMessage(run: {
  error?: string;
  result?: { summary?: string; errors?: string[] };
}): string | undefined {
  const result = run.result;
  const fromErrors = result?.errors?.map((e) => e?.trim()).find(Boolean);
  const summary = result?.summary?.trim();
  return summary || fromErrors || run.error?.trim() || undefined;
}

function toolNameOf(event: unknown): string | undefined {
  if (event === null || typeof event !== 'object') return undefined;
  const record = event as Record<string, unknown>;
  const candidates = [record.toolCall, (record.data as Record<string, unknown> | undefined)?.toolCall];
  for (const candidate of candidates) {
    if (candidate === null || typeof candidate !== 'object') continue;
    const call = candidate as Record<string, unknown>;
    if (typeof call.tool === 'string') return call.tool;
    if (typeof call.toolName === 'string') return call.toolName;
  }
  return undefined;
}

/**
 * Real executor: runs one trial through the actual server-core path
 * (startServer + client POST /execute, SSE transcript, poll /runs/:id),
 * exactly like `ct run`/REPL clients do. The server binds JobLoops to
 * process.cwd(), so trials chdir into the workdir and run sequentially;
 * by default the user's real CODETHON_HOME is kept so real-model trials
 * find their configured API key/model; sessions are keyed by workdir so
 * sequential trials do not collide.
 */
export function createServerExecutor(options: ServerExecutorOptions = {}): EvalExecutor {
  const pollMs = options.pollMs ?? 250;
  const isolatedHome = options.isolatedHome ?? false;
  return async (task, workdir): Promise<ExecutorResult> => {
    const previousCwd = process.cwd();
    const previousHome = process.env.CODETHON_HOME;
    let home: string | undefined;
    if (isolatedHome) {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-eval-home-'));
      process.env.CODETHON_HOME = home;
    }
    let handle: ServerHandle | undefined;
    const toolCalls: string[] = [];
    const events: unknown[] = [];
    try {
      process.chdir(workdir);
      handle = await startServer(0);
      const client = createClient(`http://127.0.0.1:${handle.port}`);
      const started = await client.run.execute(task.goal, {
        maxIterations: task.maxIterations ?? 150,
        ...(options.modelOverride ? { modelOverride: options.modelOverride } : {}),
      });
      const subscribed = client.run
        .subscribe(started.runId, (event) => {
          events.push(event);
          if (events.length > 500) events.shift();
          const name = toolNameOf(event);
          if (name) toolCalls.push(name);
        })
        .catch(() => undefined);
      const timeoutMs = options.timeoutMs ?? task.timeoutMs ?? 180_000;
      const deadline = Date.now() + timeoutMs;
      let run: Awaited<ReturnType<typeof client.run.get>> | undefined;
      while (Date.now() < deadline) {
        run = await client.run.get(started.runId);
        if (run.status === 'completed' || run.status === 'failed' || run.status === 'cancelled') break;
        if ((run as unknown as Record<string, unknown>).status === 'running') {
          await sleep(pollMs);
          continue;
        }
        await sleep(pollMs);
      }
      if (!run || (run.status !== 'completed' && run.status !== 'failed' && run.status !== 'cancelled')) {
        await client.run.cancel(started.runId).catch(() => undefined);
        const lastEvent = lastEventSummary(events);
        const timeoutMessage = `timeout after ${timeoutMs}ms${lastEvent ? `; last SSE: ${lastEvent}` : ''}`;
        return {
          success: false,
          summary: timeoutMessage,
          toolCalls,
          events,
          error: timeoutMessage,
          hardError: true,
        };
      }
      await Promise.race([subscribed, sleep(500)]);
      const result = run.result;
      const errorMessage = runErrorMessage(run);
      return {
        success: run.status === 'completed' && result?.success === true,
        summary: result?.summary ?? errorMessage ?? run.status,
        iterations: result?.iterations,
        usage: result?.usage,
        toolCalls,
        events,
        // Surface the real failure (result.summary/errors) rather than only
        // run.error, which is often undefined for a handled JobLoop failure.
        error: run.status === 'completed' && result?.success === true ? undefined : errorMessage,
        ...(run.status === 'cancelled' ? { hardError: true } : {}),
      };
    } finally {
      await handle?.close().catch(() => undefined);
      process.chdir(previousCwd);
      if (previousHome === undefined) delete process.env.CODETHON_HOME;
      else process.env.CODETHON_HOME = previousHome;
      if (home) fs.rmSync(home, { recursive: true, force: true });
    }
  };
}

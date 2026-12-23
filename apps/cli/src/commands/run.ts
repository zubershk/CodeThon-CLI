import type { CommandResult } from '@codethon/shared-types';
import { logger } from '../utils';
import { createClient } from '../client';
import { serviceStartCommand, serviceStatusCommand, isServiceDisabled } from './service';

/**
 * `ct run` — non-interactive AI execution for scripts and CI.
 * Submits a goal to the server, polls for completion, prints result to stdout.
 * No TTY required, no keypress handling, no full-screen rendering.
 */

const DEFAULT_SERVER_URL = 'http://127.0.0.1:4096';

function getServerUrl(): string {
  return process.env.CODETHON_SERVER_URL ?? DEFAULT_SERVER_URL;
}

async function ensureServerRunning(): Promise<boolean> {
  const status = serviceStatusCommand();
  if (status.success && (status.data as { running?: boolean })?.running) {
    return true;
  }
  if (isServiceDisabled()) {
    logger.warn('Service auto-start is disabled. Run "ct service start" manually.');
    return false;
  }
  // Don't auto-start in test environments.
  if (process.env.NODE_ENV === 'test' || process.env.CODETHON_TEST === '1') {
    return false;
  }
  const result = await serviceStartCommand();
  if (!result.success) {
    logger.error('Failed to start the server. Run "ct service start" manually.');
    return false;
  }
  // Wait briefly for the server to be ready.
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const s = serviceStatusCommand();
    if (s.success && (s.data as { running?: boolean })?.running) {
      return true;
    }
  }
  logger.error('Server did not become ready in time. Run "ct service start" manually.');
  return false;
}

export interface RunOptions {
  stream?: boolean;
  askMode?: boolean;
  dryRun?: boolean;
  maxIterations?: number;
  modelOverride?: { provider: string; modelId: string };
  agentPreset?: { name: string; model?: string; systemPrompt?: string };
  executionContext?: string;
  resume?: { sessionId?: string };
}

export async function runCommand(goal: string, opts: RunOptions = {}): Promise<CommandResult> {
  if (!goal || !goal.trim()) {
    logger.warn('Usage: ct run <goal>');
    return { success: false, message: 'Missing goal' };
  }

  const ready = await ensureServerRunning();
  if (!ready) {
    return { success: false, message: 'Server not available' };
  }

  const client = createClient(getServerUrl());
  let runId = '';

  try {
    const started = await client.run.execute(goal.trim(), opts);
    runId = started.runId;

    if (opts.stream) {
      await client.run.subscribe(runId, (event) => {
        const { type, data } = event as { type: string; data?: unknown };
        if (type === 'status') {
          const s = data as { phase?: string; description?: string; done?: boolean };
          process.stderr.write(`  ${s.phase ?? 'running'}: ${s.description ?? ''}\n`);
        } else if (type === 'token') {
          process.stderr.write((data as { text?: string }).text ?? '');
        } else if (type === 'result') {
          process.stderr.write(`\n  Result: ${(data as { summary?: string }).summary ?? 'complete'}\n`);
        } else if (type === 'error') {
          process.stderr.write(`\n  Error: ${(data as { message?: string }).message ?? 'Unknown error'}\n`);
        }
      });
    }

    // Poll for completion.
    let status = '';
    for (let i = 0; i < 600; i++) {
      await new Promise((r) => setTimeout(r, 500));
      const run = await client.run.get(runId);
      status = run.status;
      if (status === 'completed' || status === 'failed' || status === 'cancelled') {
        break;
      }
    }

    const success = status === 'completed';
    if (success) {
      logger.success(`Run ${runId} completed`);
      if (opts.stream) {
        console.log(`Summary: ${(await client.run.get(runId)).result?.summary ?? 'N/A'}`);
      }
    } else {
      logger.error(`Run ${runId} ${status}`);
    }

    return {
      success,
      message: success ? 'Run completed' : `Run ${status}`,
      data: { runId, status },
    };
  } catch (e: any) {
    const msg = e instanceof Error ? e.message : String(e);
    logger.error(msg);
    return { success: false, message: msg, data: { runId } as unknown as Record<string, unknown> };
  }
}

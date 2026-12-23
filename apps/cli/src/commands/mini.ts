import type { CommandResult } from '@codethon/shared-types';
import { logger } from '../utils';
import { createClient } from '../client';
import { getServerUrl, ensureServerRunning } from '../utils/server-client';

/**
 * `ct mini` — minimal scrollback REPL interface.
 * A simple readline loop that submits goals to the server and prints
 * events inline. No full-screen TUI, no ANSI box drawing.
 * Works in any terminal.
 */

const PROMPT = 'ct mini> ';

export async function miniCommand(): Promise<CommandResult> {
  const ready = await ensureServerRunning();
  if (!ready) {
    return { success: false, message: 'Server not available' };
  }

  const client = createClient(getServerUrl());
  const readline = require('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log('');
  logger.success('ct mini — minimal scrollback interface');
  logger.info('Type /exit or /quit to leave. Ask in plain English or use / for commands.');
  console.log('');

  const askQuestion = (q: string): Promise<string> => new Promise((resolve) => rl.question(q, resolve));

  try {
    while (true) {
      const input = await askQuestion(PROMPT);
      const trimmed = input.trim();

      if (!trimmed) {
        continue;
      }

      if (trimmed === '/exit' || trimmed === '/quit') {
        console.log('');
        logger.info('Goodbye.');
        console.log('');
        return { success: true, message: 'Goodbye.' };
      }

      if (trimmed === '/help' || trimmed === '/commands' || trimmed === '/?') {
        console.log('');
        logger.info('Commands:');
        logger.info('  /execute <goal>  Run an autonomous agent goal');
        logger.info('  /build <goal>    Build agent');
        logger.info('  /plan <goal>     Planning agent');
        logger.info('  /autofix         Auto-fix build errors');
        logger.info('  /exit, /quit     Exit mini REPL');
        console.log('');
        continue;
      }

      // Strip leading slash command prefix for server submission
      const goal = trimmed.startsWith('/') ? trimmed.slice(1).trim() : trimmed;

      try {
        const started = await client.run.execute(goal);
        await client.run.subscribe(started.runId, (event) => {
          const { type, data } = event as { type: string; data?: unknown };
          if (type === 'status') {
            const s = data as { phase?: string; description?: string; done?: boolean; error?: string };
            const phase = s.phase ?? 'running';
            const desc = s.description ?? '';
            const done = s.done ?? false;
            const err = s.error ?? '';
            if (done) {
              logger.success(`${phase}: ${desc}${err ? ` (${err})` : ''}`);
            } else {
              logger.info(`${phase}: ${desc}`);
            }
          } else if (type === 'token') {
            process.stdout.write((data as { text?: string }).text ?? '');
          } else if (type === 'result') {
            const r = data as { success?: boolean; error?: string; summary?: string };
            console.log('');
            if (r.success) {
              logger.success(r.summary ?? 'Completed');
            } else {
              logger.error(r.error ?? 'Failed');
            }
            console.log('');
          } else if (type === 'error') {
            process.stdout.write('\n');
            logger.error((data as { message?: string }).message ?? 'Unknown error');
          }
        });

        const run = await client.run.get(started.runId);
        if (run.status === 'failed') {
          logger.error(run.error ?? 'Run failed');
        }
      } catch (e: any) {
        const msg = e instanceof Error ? e.message : String(e);
        logger.error(msg);
      }
    }
  } finally {
    rl.close();
  }
}

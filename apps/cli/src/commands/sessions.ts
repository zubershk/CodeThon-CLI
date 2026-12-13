import type { CommandResult } from '@codethon/shared-types';
import { SessionStore } from '../sessions/session-store';
import { logger } from '../utils';

/** List the current project's persisted sessions (session store, #71/#77); prune=true removes expired terminal sessions (#79). */
export async function sessionsCommand(prune: boolean = false): Promise<CommandResult> {
  const store = new SessionStore();
  // Strict boolean check: REPL dispatch passes an args array, never prune.
  if (prune === true) {
    const report = store.pruneSessions();
    if (report.removed.length) {
      logger.info(`Pruned ${report.removed.length} expired terminal session(s).`);
    } else {
      logger.info('No sessions eligible for pruning (terminal, older than 90 days or beyond the newest 500).');
    }
    return { success: true, message: `Pruned ${report.removed.length} session(s)`, data: { prune: report } };
  }
  const sessions = store.listSessions();
  if (!sessions.length) {
    logger.info('No sessions found for this project yet. Start the REPL (ct) or run an execution first.');
    return { success: true, message: 'No sessions found', data: { sessions: [] } };
  }

  logger.info(`Sessions for this project (${sessions.length}):`);
  for (const s of sessions.slice(0, 50)) {
    const updated = s.updatedAt.slice(0, 19).replace('T', ' ');
    logger.info(`  ${s.sessionId}  ${s.kind}  ${s.status}  records:${s.lastSeq}  updated:${updated}  ${s.title ?? '(untitled)'}`);
  }
  if (sessions.length > 50) logger.info(`  …and ${sessions.length - 50} more`);
  logger.info('Resume with: ct --resume <session-id>   Fork with: ct --fork <session-id>[@<seq>]');

  return { success: true, message: `${sessions.length} session(s)`, data: { sessions } };
}

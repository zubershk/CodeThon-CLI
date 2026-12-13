import type { CommandResult } from '@codethon/shared-types';
import { SessionStore } from '../sessions/session-store';
import { logger } from '../utils';

/** List the current project's persisted sessions (session store, #71/#77). */
export async function sessionsCommand(): Promise<CommandResult> {
  const store = new SessionStore();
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

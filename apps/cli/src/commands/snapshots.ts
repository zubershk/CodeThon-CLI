import chalk from 'chalk';
import type { CommandResult } from '@codethon/shared-types';
import { logger } from '../utils';
import { requireApproval } from '../utils/approval';
import { canonicalProjectKey } from '../utils/config';
import { SessionStore } from '../sessions/session-store';
import { performRedo, performUndo } from '../sessions/git-shadow-snapshots';

interface GuardOptions {
  askMode?: boolean;
  dryRun?: boolean;
}

/**
 * `/undo` + `/redo` (#162, ADR 0002): staged file-level rollback of
 * the latest snapshot-attributed JobLoop iteration for this project.
 * Dry-run previews via the dryRun perform path; --ask gates the apply.
 */
async function runUndoRedo(kind: 'undo' | 'redo', options: GuardOptions): Promise<CommandResult> {
  const cwd = process.cwd();
  const store = new SessionStore(canonicalProjectKey(cwd));
  const perform = kind === 'undo' ? performUndo : performRedo;

  const preview = await perform(store, cwd, { dryRun: true });
  if (!preview.ok) {
    logger.info(preview.message);
    return { success: false, message: preview.message };
  }
  if (options.dryRun) {
    logger.info(preview.message);
    return { success: true, message: preview.message, data: { dryRun: true, changedPaths: preview.changedPaths } };
  }
  if (options.askMode) {
    const approved = await requireApproval({
      type: 'modify_file',
      description: `${kind === 'undo' ? 'Undo' : 'Redo'} iteration ${preview.iteration}`,
      details: (preview.changedPaths ?? []).join('\n'),
      risk: 'high',
    });
    if (!approved) {
      logger.info(`${kind === 'undo' ? 'Undo' : 'Redo'} cancelled (rejected)`);
      return { success: false, message: `${kind === 'undo' ? 'Undo' : 'Redo'} cancelled by user` };
    }
  }

  const outcome = await perform(store, cwd);
  if (!outcome.ok) {
    logger.warn(outcome.message);
    return { success: false, message: outcome.message };
  }
  const verb = kind === 'undo' ? 'Undid' : 'Redid';
  logger.success(`${verb} iteration ${outcome.iteration ?? '?'} in session ${outcome.sessionId ?? '?'}`);
  for (const p of outcome.restored ?? []) logger.info(`  ${chalk.hex('#82f7a6')('restored')} ${p}`);
  for (const p of outcome.removed ?? []) logger.info(`  ${chalk.hex('#ffcf5c')('removed')} ${p}`);
  if (outcome.rewound) logger.info('  checkpoint rewound to match');
  logger.info(kind === 'undo' ? 'Run /redo to cancel this staging.' : 'Staging cancelled; iteration re-applied.');
  return {
    success: true,
    message: outcome.message,
    data: {
      sessionId: outcome.sessionId,
      iteration: outcome.iteration,
      changedPaths: outcome.changedPaths,
      restored: outcome.restored,
      removed: outcome.removed,
    },
  };
}

export async function undoCommand(): Promise<CommandResult> {
  return runUndoRedo('undo', {});
}

export async function redoCommand(): Promise<CommandResult> {
  return runUndoRedo('redo', {});
}

export async function undoCommandWithFlags(_args: string[], options: GuardOptions): Promise<CommandResult> {
  return runUndoRedo('undo', options);
}

export async function redoCommandWithFlags(_args: string[], options: GuardOptions): Promise<CommandResult> {
  return runUndoRedo('redo', options);
}

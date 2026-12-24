import type { CommandResult } from '@codethon/shared-types';
import { logger } from '../utils';
import { requireApproval } from '../utils/approval';
import { canonicalProjectKey } from '../utils/config';
import { undoSnapshot, redoSnapshot, getUndoRedoStatus } from '../snapshots/snapshot-manager';

interface GuardOptions {
  askMode?: boolean;
  dryRun?: boolean;
}

/**
 * `/undo` + `/redo` (#334): storage-backed file-level rollback for the
 * current session. Captures snapshots before file-writing tool calls
 * and supports ct undo / ct redo. Dry-run previews via the dryRun path;
 * --ask gates the apply.
 */
async function runUndoRedo(kind: 'undo' | 'redo', options: GuardOptions): Promise<CommandResult> {
  const sessionId = process.env.CODETHON_SESSION_ID ?? canonicalProjectKey(process.cwd());

  if (kind === 'undo') {
    const status = getUndoRedoStatus(sessionId);
    if (!status.canUndo) {
      logger.info('Nothing to undo.');
      return { success: true, message: 'Nothing to undo' };
    }
    if (options.dryRun) {
      logger.info('[DRY RUN] Would undo the last snapshot.');
      return { success: true, message: '[DRY RUN] Would undo', data: { dryRun: true, ...status } };
    }
    if (options.askMode) {
      const approved = await requireApproval({
        type: 'modify_file',
        description: 'Undo last snapshot',
        details: 'Restores the most recent snapshot captured before a file write.',
        risk: 'high',
      });
      if (!approved) {
        logger.info('Undo cancelled (rejected)');
        return { success: false, message: 'Undo cancelled by user' };
      }
    }
    return undoSnapshot(sessionId);
  }

  // redo
  const status = getUndoRedoStatus(sessionId);
  if (!status.canRedo) {
    logger.info('Nothing to redo.');
    return { success: true, message: 'Nothing to redo' };
  }
  if (options.dryRun) {
    logger.info('[DRY RUN] Would redo the last undone snapshot.');
    return { success: true, message: '[DRY RUN] Would redo', data: { dryRun: true, ...status } };
  }
  if (options.askMode) {
    const approved = await requireApproval({
      type: 'modify_file',
      description: 'Redo last undone snapshot',
      details: 'Re-applies the most recent undone snapshot.',
      risk: 'high',
    });
    if (!approved) {
      logger.info('Redo cancelled (rejected)');
      return { success: false, message: 'Redo cancelled by user' };
    }
  }
  return redoSnapshot(sessionId);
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

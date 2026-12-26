import fs from 'fs';
import { createHash, randomUUID } from 'crypto';
import type { CommandResult } from '@codethon/shared-types';
import { logger } from '../utils';
import { createSnapshot, getSnapshot } from '../storage/db';

/**
 * Snapshot manager (#334): storage-backed undo/redo for file-writing tool
 * calls. Captures file contents before each write, stores them in the
 * persistent storage layer, and supports ct undo / ct redo per session.
 *
 * Snapshots are stored per session with an undo stack and a redo stack.
 * Undo pops from the undo stack and pushes to the redo stack; redo does
 * the reverse. Capturing a new snapshot clears the redo stack.
 */

export interface SnapshotEntry {
  snapshotId: string;
  sessionId: string;
  seq: number;
  filePath: string;
  content: string | null;
  createdAt: string;
}

export interface UndoRedoState {
  undoStack: string[]; // snapshot IDs, most recent last
  redoStack: string[]; // snapshot IDs, most recent last
  currentSeq: number;
}

/** In-memory undo/redo state per session. */
const sessionState = new Map<string, UndoRedoState>();

function getState(sessionId: string): UndoRedoState {
  let state = sessionState.get(sessionId);
  if (!state) {
    state = { undoStack: [], redoStack: [], currentSeq: 0 };
    sessionState.set(sessionId, state);
  }
  return state;
}

function hashContent(content: string | null): string {
  return createHash('sha256')
    .update(content ?? '')
    .digest('hex')
    .slice(0, 16);
}

/** Capture a snapshot of a file before it's written. Returns the snapshot ID. */
export async function captureSnapshot(
  sessionId: string,
  filePath: string,
  content: string | null,
): Promise<string | null> {
  const state = getState(sessionId);
  state.currentSeq++;

  const snapshotId = `snap_${randomUUID()}_${hashContent(content)}`;

  try {
    createSnapshot({
      snapshotId,
      sessionId,
      seq: state.currentSeq,
      filePath,
      content,
      createdAt: new Date().toISOString(),
    });
  } catch {
    // Snapshot capture failures don't block writes.
    return null;
  }

  // Push to undo stack, clear redo stack.
  state.undoStack.push(snapshotId);
  state.redoStack = [];

  // Keep undo stack bounded.
  if (state.undoStack.length > 50) {
    state.undoStack = state.undoStack.slice(-50);
  }

  return snapshotId;
}

/** Undo the last snapshot: restore the previous file content. */
export async function undoSnapshot(sessionId: string): Promise<CommandResult> {
  const state = getState(sessionId);
  if (state.undoStack.length === 0) {
    return { success: false, message: 'Nothing to undo' };
  }

  const snapshotId = state.undoStack.pop()!;
  const snapshot = getSnapshot(snapshotId);
  if (!snapshot) {
    return { success: false, message: 'Snapshot not found' };
  }

  // Push to redo stack.
  state.redoStack.push(snapshotId);

  try {
    if (snapshot.content === null) {
      // File was created by this write - undo means deleting it
      try {
        fs.unlinkSync(snapshot.filePath);
      } catch {
        // File may not exist, that's fine for undo
      }
      logger.success(`Deleted ${snapshot.filePath} (undid creation)`);
      return {
        success: true,
        message: `Deleted ${snapshot.filePath}`,
        data: { filePath: snapshot.filePath, snapshotId },
      };
    } else {
      fs.writeFileSync(snapshot.filePath, snapshot.content, 'utf-8');
      logger.success(`Restored ${snapshot.filePath}`);
      return {
        success: true,
        message: `Restored ${snapshot.filePath}`,
        data: { filePath: snapshot.filePath, snapshotId },
      };
    }
  } catch (e: any) {
    // Put it back on the undo stack on failure.
    state.undoStack.push(snapshotId);
    state.redoStack.pop();
    return {
      success: false,
      message: `Failed to restore ${snapshot.filePath}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** Redo the last undo: re-apply the undone snapshot. */
export async function redoSnapshot(sessionId: string): Promise<CommandResult> {
  const state = getState(sessionId);
  if (state.redoStack.length === 0) {
    return { success: false, message: 'Nothing to redo' };
  }

  const snapshotId = state.redoStack.pop()!;
  const snapshot = getSnapshot(snapshotId);
  if (!snapshot) {
    return { success: false, message: 'Snapshot not found' };
  }

  // Push back to undo stack.
  state.undoStack.push(snapshotId);

  try {
    if (snapshot.content === null) {
      // File was deleted by undo - redo means recreating it
      fs.writeFileSync(snapshot.filePath, '', 'utf-8');
      logger.success(`Re-created ${snapshot.filePath}`);
      return {
        success: true,
        message: `Re-created ${snapshot.filePath}`,
        data: { filePath: snapshot.filePath, snapshotId },
      };
    } else {
      fs.writeFileSync(snapshot.filePath, snapshot.content, 'utf-8');
      logger.success(`Re-applied ${snapshot.filePath}`);
      return {
        success: true,
        message: `Re-applied ${snapshot.filePath}`,
        data: { filePath: snapshot.filePath, snapshotId },
      };
    }
  } catch (e: any) {
    // Put it back on the redo stack on failure.
    state.redoStack.push(snapshotId);
    state.undoStack.pop();
    return {
      success: false,
      message: `Failed to redo ${snapshot.filePath}: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** Get undo/redo status for a session. */
export function getUndoRedoStatus(sessionId: string): {
  undoCount: number;
  redoCount: number;
  canUndo: boolean;
  canRedo: boolean;
} {
  const state = getState(sessionId);
  return {
    undoCount: state.undoStack.length,
    redoCount: state.redoStack.length,
    canUndo: state.undoStack.length > 0,
    canRedo: state.redoStack.length > 0,
  };
}

/** Clear undo/redo state for a session. */
export function clearState(sessionId: string): void {
  sessionState.delete(sessionId);
}

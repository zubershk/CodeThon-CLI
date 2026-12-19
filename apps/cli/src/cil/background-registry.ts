import { randomUUID } from 'crypto';
import type { TaskRequest, TaskStatusRequest } from './tools';

/**
 * Background-subagent registry (ADR 0007 slice 1a): the in-process
 * bookkeeping for detached subagent runs (#167), extracted from
 * JobLoop. JobLoop owns the run itself (runSubagent) and the completion
 * queue; this module owns entries, lookup, serialization, cancel, and
 * the task_status backend. Generic over the child handle so it does not
 * import JobLoop (no cycle).
 */

/** The minimal child surface the registry needs (JobLoop satisfies it). */
export interface BackgroundChildHandle {
  cancel(reason?: string): void;
}

export interface SubagentRunHooks<Child extends BackgroundChildHandle> {
  onSessionCreated?: (sessionId: string) => void;
  onChildCreated?: (child: Child) => void;
}

/** One registry entry: indexed by both handle id and (later) session id. */
export interface BackgroundSubagentEntry<Child extends BackgroundChildHandle> {
  handleId: string;
  /** Store session id once known; initially the handle id (ephemeral runs keep it). */
  sessionId: string;
  title: string;
  prompt: string;
  status: 'running' | 'completed' | 'failed';
  result?: Record<string, unknown>;
  child?: Child;
  cancelRequested?: boolean;
  completionQueued?: boolean;
}

export interface BackgroundRegistryOptions<Child extends BackgroundChildHandle> {
  /** JobLoop's runSubagent: runs the child with the parent's full context. */
  runSubagent: (req: TaskRequest, hooks?: SubagentRunHooks<Child>) => Promise<Record<string, unknown>>;
  /** Push a completion note into the loop's injection queue. */
  enqueueCompletion: (text: string) => void;
  /** True once the parent loop finished or was cancelled (notes are dropped). */
  isSettled: () => boolean;
}

export class BackgroundSubagentRegistry<Child extends BackgroundChildHandle> {
  private readonly entriesById = new Map<string, BackgroundSubagentEntry<Child>>();

  constructor(private readonly options: BackgroundRegistryOptions<Child>) {}

  /** Start a detached subagent and return the immediate background receipt. */
  launch(req: TaskRequest): Record<string, unknown> {
    const handleId = `bg-${randomUUID()}`;
    const title = req.title?.trim() || req.prompt.slice(0, 60);
    const entry: BackgroundSubagentEntry<Child> = {
      handleId,
      sessionId: handleId,
      title,
      prompt: req.prompt,
      status: 'running',
    };
    this.entriesById.set(handleId, entry);
    void this.options
      .runSubagent(req, {
        onSessionCreated: (sessionId) => {
          entry.sessionId = sessionId;
          this.entriesById.set(sessionId, entry);
        },
        onChildCreated: (child) => {
          entry.child = child;
          if (entry.cancelRequested) child.cancel('Cancelled via task_status.');
        },
      })
      .then((result) => {
        entry.status = result.success ? 'completed' : 'failed';
        entry.result = result;
        this.queueCompletion(entry);
        return result;
      })
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        entry.status = 'failed';
        entry.result = {
          success: false,
          summary: message,
          sessionId: entry.sessionId,
          iterations: 0,
          artifacts: [],
          checks: [],
          errors: [message],
        };
        this.queueCompletion(entry);
        return entry.result;
      });
    return { background: true, sessionId: entry.sessionId, status: 'running', title };
  }

  /** Unique entries (each is indexed twice once the session id is known). */
  list(): BackgroundSubagentEntry<Child>[] {
    return [...new Set(this.entriesById.values())];
  }

  get(sessionId: string): BackgroundSubagentEntry<Child> | undefined {
    return this.entriesById.get(sessionId);
  }

  serialize(entry: BackgroundSubagentEntry<Child>): Record<string, unknown> {
    return {
      sessionId: entry.sessionId,
      title: entry.title,
      status: entry.status,
      background: true,
      ...(entry.cancelRequested ? { cancelRequested: true } : {}),
      ...entry.result,
    };
  }

  /** Queue the completion note exactly once, unless the parent is settled. */
  private queueCompletion(entry: BackgroundSubagentEntry<Child>): void {
    if (entry.completionQueued) return;
    entry.completionQueued = true;
    if (this.options.isSettled()) return;
    const result = entry.result ?? {};
    const summary = typeof result.summary === 'string' && result.summary ? result.summary : '(no summary)';
    const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
    const text = [
      `<SUBAGENT_COMPLETED sessionId="${entry.sessionId}" status="${entry.status}" title="${entry.title.replace(/"/g, "'")}">`,
      `Background subagent ${entry.status}: ${summary}`,
      artifacts.length ? `Artifacts: ${artifacts.join(', ')}` : 'Artifacts: (none)',
      `Poll task_status {sessionId: "${entry.sessionId}"} for full evidence.`,
      '</SUBAGENT_COMPLETED>',
    ].join('\n');
    this.options.enqueueCompletion(text);
  }

  /**
   * task_status backend (#167): by sessionId → that entry; no
   * sessionId → list all; cancel:true cancels the named child (or
   * all running children when no sessionId is given). Unknown ids
   * return structured status, never throw.
   */
  async status(req: TaskStatusRequest): Promise<Record<string, unknown>> {
    if (!req.sessionId) {
      if (req.cancel) {
        for (const entry of this.list()) {
          if (entry.status === 'running') {
            entry.cancelRequested = true;
            entry.child?.cancel('Cancelled via task_status.');
          }
        }
      }
      return { subagents: this.list().map((entry) => this.serialize(entry)) };
    }
    const entry = this.get(req.sessionId);
    if (!entry) {
      return {
        success: false,
        sessionId: req.sessionId,
        status: 'unknown',
        error: `Unknown background subagent "${req.sessionId}"`,
      };
    }
    if (req.cancel && entry.status === 'running') {
      entry.cancelRequested = true;
      entry.child?.cancel('Cancelled via task_status.');
    }
    return this.serialize(entry);
  }

  /** Parent cancel propagation: request cancel on every running child. */
  cancelAll(reason: string): void {
    for (const entry of this.list()) {
      if (entry.status === 'running') {
        entry.cancelRequested = true;
        entry.child?.cancel(reason);
      }
    }
  }
}

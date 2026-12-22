import path from 'path';
import { AgentStateMachine } from '../core/agent-state';
import type { AgentState } from '../core/agent-state';
import { RuntimeEventBus } from '../events/event-bus';
import type { RuntimeEvent, RuntimeEventType } from '../events/types';
import type { ExecutionContextSnapshot } from '../context/execution-context';
import { ExecutionJournal } from '../journal/execution-journal';
import type { ExecutionRunMeta } from '../journal/execution-journal';
import { SessionStore } from '../sessions/session-store';
import type { SessionMeta, SessionStatus } from '../sessions/session-store';
import { canonicalProjectKey } from '../utils/config';
import type { ApprovalPort, ApprovalPortRequest } from '../utils/approval-port';
import { createDefaultApprovalPort } from '../utils/approval-rules';
import type { ScrollbackPresenter } from '../tui/scrollback-presenter';
import type { FullscreenPrototypePresenter } from '../tui/fullscreen-prototype';
import { SessionManager } from '../sessions/session-manager';
import type { JobResult, JobStatus } from '../cil/job-loop';
import type { ToolCall, ToolResult } from '../cil/tools';
import { redactSecrets, redactValue } from '../security/redact';

export interface AgentRuntimeOptions {
  cwd: string;
  command: string;
  goal: string;
}

interface PendingApproval {
  req: ApprovalPortRequest;
  resolve: (granted: boolean) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

export class AgentRuntime {
  readonly bus: RuntimeEventBus;
  readonly journal: ExecutionJournal;
  readonly sessionStore: SessionStore;
  readonly sessionMeta: SessionMeta;
  readonly meta: ExecutionRunMeta;
  readonly approvalPort: ApprovalPort = new AgentRuntimeApprovalPort(this);
  private presenter: ScrollbackPresenter | FullscreenPrototypePresenter | null = null;
  private inputArbiterAttached = false;
  private approvalQueue: PendingApproval[] = [];

  get sessionId(): string {
    return this.sessionMeta.sessionId;
  }
  private readonly state = new AgentStateMachine();
  private completed = false;

  constructor(private readonly options: AgentRuntimeOptions) {
    this.meta = new SessionManager(options.cwd).create(options.command, options.goal);
    this.journal = new ExecutionJournal(options.cwd, this.meta);
    this.sessionStore = new SessionStore(canonicalProjectKey(options.cwd));
    this.sessionMeta = this.sessionStore.createSession({ kind: 'run', title: options.goal });
    this.bus = new RuntimeEventBus((event) => this.journal.append(event));
  }

  start(): void {
    this.emit('TASK_STARTED', `Started ${this.options.command}: ${this.options.goal}`, {
      data: { goal: this.options.goal },
    });
    this.transition('ANALYZING', 'runtime started');
    this.saveCheckpoint('runtime-started');
  }

  modelActivity(chars: number): void {
    if (this.completed) return;
    this.emit('MODEL_CALLED', `Model streaming planning output (${chars.toLocaleString()} chars)`, {
      data: { chars },
    });
  }

  contextBuilt(snapshot: ExecutionContextSnapshot): void {
    if (this.completed) return;
    this.transition('BUILDING_CONTEXT', 'execution context snapshot built');
    this.emit('CONTEXT_BUILT', snapshot.summary, {
      data: { snapshot },
    });
  }

  handleStatus(status: JobStatus): void {
    if (this.completed) return;

    if (status.phase === 'plan' && !status.done) {
      this.transition('PLANNING', `planning iteration ${status.iteration + 1}`);
      this.emit('PLAN_CREATED', `Planning step ${status.iteration + 1}`, {
        iteration: status.iteration + 1,
        data: { evidence: status.evidence },
      });
      if (status.usage) {
        this.emit(
          'MODEL_CALLED',
          `Model step ${status.iteration + 1}: ${status.usage.promptTokens} in · ${status.usage.completionTokens} out`,
          {
            iteration: status.iteration + 1,
            data: { usage: status.usage },
          },
        );
      }
      this.saveCheckpoint('planning', { iteration: status.iteration + 1 });
      return;
    }

    if (status.phase === 'tool_call' && status.toolCall) {
      this.transition(this.stateForTool(status.toolCall), `running ${status.toolCall.tool}`);
      this.emit('TOOL_STARTED', this.describeToolCall(status.toolCall), {
        iteration: status.iteration + 1,
        tool: status.toolCall.tool,
        target: this.targetFromToolCall(status.toolCall),
        data: { args: status.toolCall.args },
      });
      return;
    }

    if (status.phase === 'tool_result' && status.toolResult) {
      this.recordToolResult(status.toolResult, status.iteration + 1);
      this.saveCheckpoint('tool-result', { iteration: status.iteration + 1, evidence: status.evidence });
      return;
    }

    if (status.phase === 'done') {
      if (status.error) {
        this.transition('FAILED', status.error);
        this.emit('TASK_FAILED', status.error, { iteration: status.iteration + 1, data: { receipt: status.receipt } });
        this.journal.complete('failed', status.error);
        this.markSessionStatus('failed');
        this.completed = true;
        return;
      }

      this.transition('COMPLETED', 'completion receipt created');
      this.emit('RECEIPT_CREATED', status.description || 'Completion receipt created', {
        iteration: status.iteration + 1,
        data: { receipt: status.receipt },
      });
      this.emit('TASK_COMPLETED', status.description || 'Task completed', {
        iteration: status.iteration + 1,
        data: { receipt: status.receipt },
      });
      this.journal.complete('completed', status.description || 'Task completed');
      this.markSessionStatus('completed');
      this.completed = true;
    }
  }

  complete(result: JobResult): void {
    if (this.completed) return;

    if (result.success) {
      this.transition('COMPLETED', 'job loop returned success');
      this.emit('TASK_COMPLETED', result.summary || 'Task completed', { data: { receipt: result.receipt } });
      this.journal.complete('completed', result.summary || 'Task completed');
      this.markSessionStatus('completed');
      this.completed = true;
      return;
    }

    const interrupted =
      /interrupt|cancel/i.test(result.summary || '') || result.errors.some((error) => /interrupt|cancel/i.test(error));
    if (interrupted) {
      this.cancel(result.summary || 'Execution interrupted by user.');
      return;
    }

    this.transition('FAILED', 'job loop returned incomplete');
    this.emit('TASK_FAILED', result.summary || 'Task incomplete', {
      data: { errors: result.errors, receipt: result.receipt },
    });
    this.journal.complete('failed', result.summary || 'Task incomplete');
    this.saveCheckpoint('failed', { result });
    this.markSessionStatus('failed');
    this.completed = true;
  }

  cancel(reason: string): void {
    if (this.completed) return;
    this.transition('CANCELLED', reason);
    this.emit('TASK_CANCELLED', reason);
    this.journal.complete('cancelled', reason);
    this.saveCheckpoint('cancelled', { reason });
    this.markSessionStatus('cancelled');
    this.completed = true;
  }

  private transition(to: AgentState, reason: string): void {
    const from = this.state.current();
    let transition;
    try {
      transition = this.state.transition(to, reason);
    } catch {
      transition = this.state.transition('FAILED', `invalid transition from ${from} to ${to}: ${reason}`);
    }
    this.emit('STATE_CHANGED', `${transition.from} -> ${transition.to}: ${reason}`, {
      previousState: transition.from,
      state: transition.to,
      data: { reason },
    });
  }

  private recordToolResult(result: ToolResult, iteration: number): void {
    const ok = !result.error;
    const type: RuntimeEventType = ok ? 'TOOL_COMPLETED' : 'TOOL_FAILED';
    this.emit(type, this.describeToolResult(result), {
      iteration,
      tool: result.tool,
      durationMs: (result.elapsed || 0) * 1000,
      target: this.targetFromToolResult(result),
      data: { output: this.trimOutput(result.output), error: result.error },
    });

    if (result.tool === 'write_file' && ok) {
      this.emit('FILE_UPDATED', this.describeToolResult(result), {
        iteration,
        tool: result.tool,
        target: this.targetFromToolResult(result),
      });
    }

    if (result.tool === 'read_file' && ok) {
      this.emit('FILE_READ', this.describeToolResult(result), {
        iteration,
        tool: result.tool,
        target: this.targetFromToolResult(result),
      });
    }

    if (result.tool === 'run_command') {
      this.emit(ok ? 'COMMAND_EXECUTED' : 'COMMAND_FAILED', this.describeToolResult(result), {
        iteration,
        tool: result.tool,
        durationMs: (result.elapsed || 0) * 1000,
        data: { output: this.trimOutput(result.output), error: result.error },
      });
    }
  }

  attachPresenter(presenter: ScrollbackPresenter | FullscreenPrototypePresenter | null): void {
    this.presenter = presenter;
  }

  attachInputArbiter(): void {
    this.inputArbiterAttached = true;
  }

  detachInputArbiter(): void {
    this.inputArbiterAttached = false;
    while (this.approvalQueue.length > 0) {
      this.settleApproval(this.approvalQueue[0], false);
    }
  }

  hasInputArbiter(): boolean {
    return this.inputArbiterAttached;
  }

  hasPendingApproval(): boolean {
    return this.approvalQueue.length > 0;
  }

  /** Queue an approval for the input arbiter (FIFO; only the head is presented). */
  enqueueApproval(req: ApprovalPortRequest, signal?: AbortSignal): Promise<boolean> {
    return new Promise((resolve) => {
      if (signal?.aborted) {
        resolve(false);
        return;
      }
      const entry: PendingApproval = { req, resolve, signal };
      if (signal) {
        entry.onAbort = () => this.settleApproval(entry, false);
        signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      this.approvalQueue.push(entry);
      if (this.approvalQueue.length === 1) this.presentApprovalHead();
    });
  }

  /** Invoked when the user answers "always" (#124): granted + rule persisted by the wired callback. */
  onApprovalRemembered: ((req: ApprovalPortRequest) => void) | null = null;

  /** Feed one arbiter input line to the pending approval, if any. Returns true when consumed.
   * Answers: `y`/`yes` approve · `always`/`a` approve + remember · `reject-all` denies every pending · anything else rejects the head. */
  answerPendingApproval(line: string): boolean {
    const head = this.approvalQueue[0];
    if (!head) return false;
    const answer = line.trim().toLowerCase();
    if (answer === 'reject-all') {
      this.rejectAllPending();
      return true;
    }
    const remember = answer === 'always' || answer === 'a';
    const granted = remember || answer === 'y' || answer === 'yes';
    if (remember && granted) {
      try {
        this.onApprovalRemembered?.(head.req);
      } catch {
        /* persistence callback must not break the answer */
      }
    }
    this.settleApproval(head, granted);
    return true;
  }

  /** Deny every pending approval (#124 reject-all). Returns how many were settled. */
  rejectAllPending(): number {
    let count = 0;
    while (this.approvalQueue.length > 0) {
      this.settleApproval(this.approvalQueue[0], false);
      count++;
    }
    return count;
  }

  private settleApproval(entry: PendingApproval, granted: boolean): void {
    const idx = this.approvalQueue.indexOf(entry);
    if (idx < 0) return;
    this.approvalQueue.splice(idx, 1);
    if (entry.signal && entry.onAbort) {
      entry.signal.removeEventListener('abort', entry.onAbort);
    }
    entry.resolve(granted);
    if (this.approvalQueue.length > 0) this.presentApprovalHead();
  }

  private presentApprovalHead(): void {
    const head = this.approvalQueue[0];
    if (!head) return;
    if (this.presenter) {
      this.presenter.renderApprovalRequest(head.req);
    } else {
      console.log(`  ◆ Approval needed: ${head.req.description}`);
      if (head.req.diffSummary) console.log(head.req.diffSummary);
      console.log('  [y] approve · anything else rejects');
    }
  }

  emitApprovalRequested(req: ApprovalPortRequest): void {
    this.emit('APPROVAL_REQUESTED', `Approval requested: ${req.description}`, {
      data: {
        approvalId: req.id,
        tool: req.tool,
        risk: req.risk,
        permission: req.permission,
        targetPath: req.targetPath,
        command: req.command,
        diffSummary: req.diffSummary,
        // Structured diff metadata only (#161): contents never journal.
        ...(req.diff
          ? {
              diffPath: req.diff.path,
              diffOldChars: req.diff.oldText?.length ?? null,
              diffNewChars: req.diff.newText?.length ?? null,
              diffTruncated: req.diff.truncated === true,
            }
          : {}),
      },
    });
  }

  /** Rule-based resolution (#124): journaled with the winning rule id. */
  emitApprovalRuleResolved(req: ApprovalPortRequest, granted: boolean, ruleId: string): void {
    this.emit(
      granted ? 'APPROVAL_GRANTED' : 'APPROVAL_DENIED',
      `${granted ? 'Approved' : 'Denied'} by rule: ${req.description}`,
      {
        data: { approvalId: req.id, tool: req.tool, outcome: granted ? 'allowed-by-rule' : 'denied-by-rule', ruleId },
      },
    );
  }

  emitApprovalResolved(req: ApprovalPortRequest, granted: boolean, cancelled: boolean): void {
    const outcome = granted ? 'granted' : cancelled ? 'cancelled' : 'denied';
    this.emit(
      granted ? 'APPROVAL_GRANTED' : 'APPROVAL_DENIED',
      `${granted ? 'Approved' : 'Denied'}: ${req.description}${cancelled ? ' (cancelled)' : ''}`,
      {
        data: { approvalId: req.id, tool: req.tool, outcome },
      },
    );
  }

  emitSteeringQueued(text: string): void {
    this.emit('STEERING_QUEUED', `Steering queued: ${text.slice(0, 80)}`, { data: { text } });
  }

  emitSteeringInjected(text: string): void {
    this.emit('STEERING_INJECTED', `Steering applied: ${text.slice(0, 80)}`, { data: { text } });
  }

  /** Subagent lifecycle (#123): journaled so delegated work is auditable. */
  emitSubagentEvent(event: {
    kind: 'started' | 'completed' | 'failed';
    prompt: string;
    title?: string;
    sessionId?: string;
    success?: boolean;
    summary?: string;
    iterations?: number;
  }): void {
    const type =
      event.kind === 'started'
        ? 'SUBAGENT_STARTED'
        : event.kind === 'completed'
          ? 'SUBAGENT_COMPLETED'
          : 'SUBAGENT_FAILED';
    const label = event.title || event.prompt;
    const message =
      event.kind === 'started'
        ? `Subagent started: ${label.slice(0, 80)}`
        : `Subagent ${event.kind}: ${label.slice(0, 60)}${event.summary ? ` — ${event.summary.slice(0, 80)}` : ''}`;
    this.emit(type, message, {
      data: {
        sessionId: event.sessionId,
        title: event.title,
        prompt: event.prompt.slice(0, 200),
        success: event.success,
        iterations: event.iterations,
      },
    });
  }

  private markSessionStatus(status: SessionStatus): void {
    try {
      this.sessionStore.updateMeta(this.sessionMeta.sessionId, { status });
    } catch {
      /* best effort */
    }
  }

  private saveCheckpoint(reason: string, data: Record<string, unknown> = {}): void {
    const stateBeforeCheckpoint = this.state.current();
    this.transition('CHECKPOINTING', reason);
    const checkpoint = {
      runId: this.meta.runId,
      goal: this.options.goal,
      // Record the meaningful state the run was in, not the transient pause.
      state: stateBeforeCheckpoint,
      savedAt: new Date().toISOString(),
      journalDir: this.journal.paths.runDir,
      data,
    };
    const safeCheckpoint = redactValue(checkpoint) as typeof checkpoint;
    try {
      this.sessionStore.appendRecord(this.sessionMeta.sessionId, 'runtime-checkpoint', {
        source: 'agent-runtime',
        reason,
        state: stateBeforeCheckpoint,
        goal: this.options.goal,
        data: safeCheckpoint.data,
      });
    } catch (err) {
      console.error(
        `[codethon] warning: runtime checkpoint persistence failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    this.emit('CHECKPOINT_CREATED', `Checkpoint saved: ${reason}`, { data: checkpoint });
    const isTerminal =
      stateBeforeCheckpoint === 'COMPLETED' ||
      stateBeforeCheckpoint === 'FAILED' ||
      stateBeforeCheckpoint === 'CANCELLED';
    if (stateBeforeCheckpoint !== 'CHECKPOINTING' && !isTerminal) {
      this.transition(stateBeforeCheckpoint, 'checkpoint saved, resuming prior state');
    }
  }

  private emit(type: RuntimeEventType, message: string, extra: Partial<RuntimeEvent> = {}): void {
    // Everything journaled is redacted first: tool args (incl. file contents),
    // outputs and messages must never persist credential-shaped strings.
    const safeExtra: Partial<RuntimeEvent> = { ...extra };
    if (typeof safeExtra.target === 'string') safeExtra.target = redactSecrets(safeExtra.target);
    if (safeExtra.data !== undefined) {
      const data = redactValue(safeExtra.data) as Record<string, unknown>;
      if (data && typeof data === 'object' && data.args && typeof data.args === 'object') {
        data.args = this.truncateToolArgs(data.args as Record<string, unknown>);
      }
      safeExtra.data = data as RuntimeEvent['data'];
    }
    this.bus.emit({
      id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
      runId: this.meta.runId,
      timestamp: new Date().toISOString(),
      type,
      message: redactSecrets(message),
      ...safeExtra,
    });
  }

  private truncateToolArgs(args: Record<string, unknown>): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      out[key] =
        key === 'content' && typeof value === 'string' && value.length > 200
          ? `${value.slice(0, 200)}…[truncated ${value.length} chars]`
          : value;
    }
    return out;
  }

  private stateForTool(call: ToolCall): AgentState {
    if (call.tool === 'run_command')
      return /test|build|typecheck|lint|check/i.test(String(call.args?.command || '')) ? 'VERIFYING' : 'EXECUTING';
    if (call.tool === 'write_file') return 'EXECUTING';
    return 'UNDERSTANDING_REPOSITORY';
  }

  private describeToolCall(call: ToolCall): string {
    const target = this.targetFromToolCall(call);
    return target ? `${call.tool.replace(/_/g, ' ')}: ${target}` : call.tool.replace(/_/g, ' ');
  }

  private describeToolResult(result: ToolResult): string {
    const output = (result.output || '').split(/\r?\n/).find(Boolean)?.trim();
    if (result.error) return `${result.tool.replace(/_/g, ' ')} failed: ${result.error}`;
    return output || `${result.tool.replace(/_/g, ' ')} completed`;
  }

  private targetFromToolCall(call: ToolCall): string | undefined {
    const args = call.args || {};
    for (const key of ['path', 'file', 'filePath', 'filename', 'target', 'url', 'query', 'command']) {
      if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
    }
    return undefined;
  }

  private targetFromToolResult(result: ToolResult): string | undefined {
    const line = (result.output || '').split(/\r?\n/).find(Boolean)?.trim();
    if (!line) return undefined;
    const wrote = line.match(/^Wrote\s+(.+?)\s+\(/i);
    if (wrote) return wrote[1];
    const read = line.match(/^(.+?)\s+\(\d+\s+lines\)/i);
    if (read) return read[1];
    return undefined;
  }

  private trimOutput(output: string): string {
    const clean = (output || '').replace(/\r/g, '').trim();
    return clean.length > 1200 ? `${clean.slice(0, 1200)}\n...truncated` : clean;
  }

  journalPathForDisplay(): string {
    return path.relative(this.options.cwd, this.journal.paths.runDir) || this.journal.paths.runDir;
  }

  /** Project directory the runtime operates in (used by default policy ports, #284). */
  get cwd(): string {
    return this.options.cwd;
  }
}

/**
 * Live approval port (#101): emits first-class approval events, then
 * either answers through the run input arbiter (execute modes attach
 * one) or falls back to the fail-closed CLI port. Non-TTY always
 * resolves through the CLI port's instant deny.
 */
class AgentRuntimeApprovalPort implements ApprovalPort {
  constructor(private readonly runtime: AgentRuntime) {}

  async request(req: ApprovalPortRequest, signal?: AbortSignal): Promise<boolean> {
    this.runtime.emitApprovalRequested(req);
    const granted = this.runtime.hasInputArbiter()
      ? await this.runtime.enqueueApproval(req, signal)
      : await createDefaultApprovalPort(this.runtime.cwd).request(req, signal);
    this.runtime.emitApprovalResolved(req, granted, signal?.aborted === true);
    return granted;
  }
}

import readline from 'readline';
import type { CommandResult } from '@codethon/shared-types';
import { JobLoop } from '../cil/job-loop';
import type { CheckpointState, CompactionRecord, JobStatus, ResumeFromCheckpoint, TurnUsage } from '../cil/job-loop';
import type { ExecutionReceipt } from '../cil/execution-ledger';
import { AgentRuntime } from '../runtime/agent-runtime';
import {
  buildExecutionContextSnapshot,
  formatExecutionContextForPrompt,
  type ExecutionContextSnapshot,
} from '../context/execution-context';
import { SessionStore } from '../sessions/session-store';
import { ScrollbackPresenter, resolveDisplayContext, scrubToolMarkup } from '../tui/scrollback-presenter';
import { FullscreenPrototypePresenter, shouldUseFullscreenPresenter } from '../tui/fullscreen-prototype';
import { canonicalProjectKey, getLLMConfig } from '../utils/config';
import { logger } from '../utils';
import { theme } from '../ui/theme';
import { stripAnsi, truncateText } from '../ui/terminal-text';
import { currentDisplayMode } from '../ui/display-mode';
import { PrintModeApprovalPort } from '../utils/approval-port';
import { loadMcpServers } from '../mcp/mcp-config';
import type { AgentPreset } from '../agents/agent-presets';
import { ApprovalRuleStore, loadPermissionRules, PolicyApprovalPort } from '../utils/approval-rules';

/** Real-stdout writer captured at load, before --print/--output-json redirect wrappers patch process.stdout (#106). */
const REAL_STDOUT_WRITE = process.stdout.write.bind(process.stdout);

export interface ExecuteCommandOptions {
  printMode?: boolean;
  writeStdout?: (text: string) => void;
  /** Per-run provider/model override (#149 markdown command frontmatter). */
  modelOverride?: { provider: string; modelId: string };
  /** Extra execution context appended to the project-context prompt (#149 agent presets). */
  executionContext?: string;
  /** Active agent preset (#198): read-only presets constrain the loop executor. */
  agentPreset?: AgentPreset;
  /**
   * Cap on loop iterations (default 40). For embedding and tests: flows that
   * can never satisfy completion verification would otherwise burn the full
   * budget, making them slow and timeout-prone.
   */
  maxIterations?: number;
}

interface ExecuteResumeContext {
  from: ResumeFromCheckpoint;
  store: SessionStore;
  sessionId: string;
}

/** JobLoop persistence wiring: checkpoint/usage/compaction events into the run's store session (#78). */
function runSessionOptions(store: SessionStore, sessionId: string) {
  return {
    onCheckpoint: (state: CheckpointState) =>
      store.appendRecord(sessionId, 'checkpoint', { source: 'jobloop', ...state }),
    onUsageRecord: (usage: TurnUsage, iteration: number) =>
      store.appendRecord(sessionId, 'usage', { ...usage, iteration }),
    onCompaction: (record: CompactionRecord) => store.appendRecord(sessionId, 'compaction', { ...record }),
  };
}

function sumUsageRecords(store: SessionStore, sessionId: string): TurnUsage {
  const totals: TurnUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, estimated: false };
  const loaded = store.loadSession(sessionId);
  if (!loaded) return totals;
  for (const rec of loaded.records) {
    if (rec.type !== 'usage') continue;
    totals.promptTokens += typeof rec.data.promptTokens === 'number' ? rec.data.promptTokens : 0;
    totals.completionTokens += typeof rec.data.completionTokens === 'number' ? rec.data.completionTokens : 0;
    totals.totalTokens += typeof rec.data.totalTokens === 'number' ? rec.data.totalTokens : 0;
    totals.costUsd += typeof rec.data.costUsd === 'number' ? rec.data.costUsd : 0;
    if (rec.data.estimated === true) totals.estimated = true;
  }
  return totals;
}

function resolveExecuteResume(store: SessionStore, sessionId?: string): ExecuteResumeContext | null {
  const checkpoint = sessionId
    ? JobLoop.loadStoredCheckpoint(store, sessionId)
    : JobLoop.findLatestResumableRunSession(store);
  if (!checkpoint) return null;
  return {
    store,
    sessionId: checkpoint.sessionId,
    from: {
      conversation: checkpoint.conversation,
      iteration: checkpoint.iteration,
      snapshot: checkpoint.snapshot,
      usage: sumUsageRecords(store, checkpoint.sessionId),
    },
  };
}

function markRunSession(store: SessionStore, sessionId: string, success: boolean): void {
  try {
    store.updateMeta(sessionId, { status: success ? 'completed' : 'failed' });
  } catch {
    /* best effort */
  }
}

const MAX_PREVIEW_CHARS = 6000;
const INTERRUPT_DEBOUNCE_MS = 750;

function fmtTime(seconds?: number): string {
  if (seconds == null) return '';
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}m ${s}s`;
}

function ringTerminal(): void {
  // Bell follows the resolved display mode (#105): reduced-motion,
  // dumb, CI, and screen-reader modes are silent. Print mode never
  // rings (the bell byte would pollute the clean-stdout contract).
  if (!currentDisplayMode().bell) return;
  if (!process.stdout.isTTY || process.env.CODETHON_NOTIFY === '0') return;
  process.stdout.write('\x07');
}

/** The only text --print mode writes to stdout (#106): status line, scrubbed summary, session/journal handles. */
export function formatPrintSummary(
  result: { success: boolean; iterations: number; elapsed: number; summary: string },
  sessionId: string,
  journalPath: string,
): string {
  const lines = [
    `${result.success ? 'Execution complete' : 'Execution incomplete'} · ${result.iterations} step${result.iterations === 1 ? '' : 's'} · ${fmtTime(result.elapsed) || '0s'}`,
  ];
  const clean = scrubToolMarkup(result.summary || '');
  if (clean) lines.push(clean);
  lines.push(`Session: ${sessionId}`, `Journal: ${journalPath}`);
  return lines.join('\n') + '\n';
}

function notifyExecutionResult(result: {
  success: boolean;
  iterations: number;
  elapsed: number;
  summary: string;
  receipt?: ExecutionReceipt;
}): void {
  ringTerminal();
  const status = result.success ? 'Execution complete' : 'Execution incomplete';
  const detail = `${result.iterations} step${result.iterations === 1 ? '' : 's'} · ${fmtTime(result.elapsed) || '0s'}`;

  if (result.success) {
    logger.success(`${status} · ${detail}`);
    const delivered = result.receipt?.artifacts
      .filter((artifact) => !artifact.dryRun)
      .map((artifact) => formatPath(artifact.path, 40))
      .slice(0, 4);
    if (delivered && delivered.length > 0) {
      logger.info(`Delivered: ${delivered.join(', ')}`);
    }
    return;
  }

  logger.warn(`${status} · ${detail}`);
}

function formatPath(value: string | null, width = 72): string {
  if (!value) return '';
  const normalized = value.replace(/\\/g, '/');
  const cwd = process.cwd().replace(/\\/g, '/');
  const relative = normalized.startsWith(cwd) ? normalized.slice(cwd.length).replace(/^\/+/, '') : normalized;
  return truncateText(relative || '.', width);
}

async function executeLineMode(
  goal: string,
  askMode: boolean,
  dryRun: boolean,
  modelLabel: string,
  contextSnapshot: ExecutionContextSnapshot,
  promptContext: string,
  resume?: ExecuteResumeContext,
  presenter: ScrollbackPresenter | FullscreenPrototypePresenter = new ScrollbackPresenter(resolveDisplayContext()),
  printMode = false,
  writeStdout: (text: string) => void = (text) => {
    REAL_STDOUT_WRITE(text);
  },
  modelOverride?: { provider: string; modelId: string },
  agentPreset?: AgentPreset,
  maxIterations = 40,
): Promise<CommandResult> {
  const runtime = new AgentRuntime({ cwd: process.cwd(), command: 'execute', goal });
  // --print (#106): approvals fail closed regardless of TTY, still
  // journaled as first-class events through the runtime.
  // Permission rules (#124): saved allow/deny rules short-circuit the
  // prompt (deny always wins); "always" answers persist allow rules.
  // Print mode bypasses rules entirely — its fail-closed deny is absolute.
  const ruleStore = new ApprovalRuleStore();
  runtime.onApprovalRemembered = (req) => {
    ruleStore.rememberApproval(req);
  };
  const approvalPort = printMode
    ? new PrintModeApprovalPort({
        onRequest: (req) => runtime.emitApprovalRequested(req),
        onResolved: (req, granted, cancelled) => runtime.emitApprovalResolved(req, granted, cancelled),
      })
    : new PolicyApprovalPort(runtime.approvalPort, ruleStore, {
        permissions: loadPermissionRules(process.cwd()),
        onRuleDecision: (req, decision, rule) => runtime.emitApprovalRuleResolved(req, decision === 'allow', rule.id),
      });
  const loop = new JobLoop(
    process.cwd(),
    maxIterations,
    askMode,
    dryRun,
    false,
    {},
    {
      ...runSessionOptions(resume?.store ?? runtime.sessionStore, resume?.sessionId ?? runtime.sessionId),
      approvalPort,
      // MCP servers from user config (~/.codethon/mcp.json, #122);
      // absent file = no MCP tools, run unaffected.
      mcpServers: loadMcpServers(),
      // Subagents (#123): child sessions live in the same store;
      // lifecycle emits first-class journal events.
      subagentSessionStore: resume?.store ?? runtime.sessionStore,
      onSubagentEvent: (event) => runtime.emitSubagentEvent(event),
      // Git-shadow snapshots (#162): execute runs opt in (layered
      // snapshots.enabled=false still disables).
      snapshots: true,
      modelOverride,
      agentPreset,
      onSteeringEvent: (kind, text) => {
        if (kind === 'queued') runtime.emitSteeringQueued(text);
        else runtime.emitSteeringInjected(text);
      },
    },
  );
  loop.setExecutionContext(promptContext);
  const startMs = Date.now();
  let interruptCount = 0;
  let lastInterruptAt = 0;
  let cancellationRequested = false;
  let plannerBuffer = '';
  let lastPlannerPulse = 0;

  const cleanupSignalHandlers = () => {
    process.off('SIGINT', handleSignal);
    process.off('SIGTERM', handleSignal);
  };

  const handleSignal = () => {
    const now = Date.now();
    if (now - lastInterruptAt < INTERRUPT_DEBOUNCE_MS) return;
    lastInterruptAt = now;

    if (!cancellationRequested) {
      cancellationRequested = true;
      interruptCount = 1;
      loop.cancel('Execution interrupted by user.');
      runtime.cancel('Execution interrupted by user.');
      process.stderr.write(
        '\nExecution interrupted. Waiting for the current step to stop. Press Ctrl+C again if it is stuck.\n',
      );
      return;
    }

    interruptCount++;
    if (interruptCount > 1) {
      runtime.cancel('Execution interrupted by user. Force quit requested.');
      cleanupSignalHandlers();
      process.stderr.write('\nExecution interrupted. Force quitting.\n');
      process.exit(130);
    }
  };

  process.on('SIGINT', handleSignal);
  process.on('SIGTERM', handleSignal);

  presenter.renderStart({
    goal,
    model: modelLabel,
    sessionId: runtime.meta.runId,
    journalPath: runtime.journalPathForDisplay(),
    askMode,
    dryRun,
  });

  const unsubscribe = runtime.bus.subscribe((event) => presenter.renderEvent(event, startMs));
  runtime.start();
  runtime.contextBuilt(contextSnapshot);

  // Single stdin arbiter for the run (#101 approvals + #103 steering):
  // lines answer a pending approval first, otherwise queue as steering.
  runtime.attachPresenter(presenter);
  // No stdin arbiter in --print mode: print runs are non-interactive
  // (approvals deny, steering input is not consumed).
  const inputReader =
    process.stdin.isTTY && !printMode ? readline.createInterface({ input: process.stdin, terminal: false }) : null;
  if (inputReader) {
    runtime.attachInputArbiter();
    inputReader.on('line', (line: string) => {
      if (runtime.answerPendingApproval(line)) return;
      const text = line.trim();
      if (!text) return;
      if (loop.enqueueSteering(text)) presenter.renderSteeringQueued(text);
      else presenter.renderSteeringRejected(text);
    });
  }

  try {
    const result = await loop.execute(
      goal,
      (status: JobStatus) => {
        runtime.handleStatus(status);
        if (status.phase === 'plan' && !status.done) {
          plannerBuffer = '';
          lastPlannerPulse = 0;
        }
      },
      (token: string) => {
        plannerBuffer += token;
        if (plannerBuffer.length > MAX_PREVIEW_CHARS) {
          plannerBuffer = plannerBuffer.slice(-MAX_PREVIEW_CHARS);
        }
        presenter.writeToken(token);

        const now = Date.now();
        if (now - lastPlannerPulse > 4000) {
          const chars = stripAnsi(plannerBuffer).length;
          runtime.modelActivity(chars);
          lastPlannerPulse = now;
        }
      },
      resume?.from,
    );

    presenter.flushTokens();
    runtime.complete(result);
    if (resume) markRunSession(resume.store, resume.sessionId, result.success);
    if (printMode) {
      // Progress + receipt render to the stderr-bound presenter; stdout
      // carries only the final summary (#106).
      presenter.renderReceipt(result, runtime.journalPathForDisplay());
      writeStdout(formatPrintSummary(result, runtime.sessionId, runtime.journalPathForDisplay()));
    } else {
      logger.divider();
      notifyExecutionResult(result);
      presenter.renderReceipt(result, runtime.journalPathForDisplay());
      console.log('');
    }

    return {
      success: result.success,
      message: result.summary,
      data: result as unknown as Record<string, unknown>,
    };
  } finally {
    inputReader?.close();
    runtime.detachInputArbiter();
    runtime.attachPresenter(null);
    unsubscribe();
    cleanupSignalHandlers();
  }
}

export async function executeCommand(
  goal: string,
  askMode = false,
  dryRun = false,
  tuiPreference = false,
  resume?: { sessionId?: string },
  options?: ExecuteCommandOptions,
): Promise<CommandResult> {
  const printMode = options?.printMode === true;
  const fail = (message: string): CommandResult => {
    if (printMode) process.stderr.write(`${message}\n`);
    return { success: false, message };
  };
  let resumeContext: ExecuteResumeContext | undefined;
  if (resume) {
    const store = new SessionStore(canonicalProjectKey(process.cwd()));
    const resolved = resolveExecuteResume(store, resume.sessionId);
    if (!resolved) {
      return fail(
        resume.sessionId
          ? `No resumable checkpoint for session ${resume.sessionId} (missing or already completed).`
          : 'No resumable execution session found. Run a new execution first.',
      );
    }
    resumeContext = resolved;
    if (!goal) goal = JobLoop.loadStoredCheckpoint(store, resolved.sessionId)?.goal ?? '';
    if (!goal) {
      return fail('Resumable session has no recorded goal. Start a new execution instead.');
    }
  }
  if (!goal) {
    process.stderr.write(
      `${theme.style('Error: No goal specified.', 'error')} Usage: /execute <goal> inside ct, or ct execute <goal> from your shell\n`,
    );
    return { success: false, message: 'No goal specified' };
  }

  const config = getLLMConfig();
  const modelLabel = config.model?.split('/').pop() || config.model || 'unknown';
  const contextSnapshot = await buildExecutionContextSnapshot(goal, process.cwd());
  const effectiveExecutionContext = options?.executionContext ?? options?.agentPreset?.systemPrompt;
  const promptContext =
    formatExecutionContextForPrompt(contextSnapshot) +
    (effectiveExecutionContext ? `\n\n${effectiveExecutionContext}` : '');

  // --print (#106): bind the presenter to stderr explicitly so progress
  // never touches the piped-stdout contract, even without the CLI-level
  // redirect wrapper.
  const presenter = printMode
    ? new ScrollbackPresenter(
        resolveDisplayContext({
          stdout: process.stderr as unknown as NodeJS.WriteStream,
          columns: process.stderr.columns ?? process.stdout.columns ?? 80,
          isTTY: Boolean(process.stderr.isTTY),
        }),
      )
    : shouldUseFullscreenPresenter({ printMode: false, tuiFlag: tuiPreference === true, env: process.env })
      ? new FullscreenPrototypePresenter(resolveDisplayContext())
      : undefined;

  return executeLineMode(
    goal,
    askMode,
    dryRun,
    modelLabel,
    contextSnapshot,
    promptContext,
    resumeContext,
    presenter,
    printMode,
    options?.writeStdout,
    options?.modelOverride,
    options?.agentPreset,
    options?.maxIterations,
  );
}

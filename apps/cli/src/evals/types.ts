import type { TurnUsage } from '../cil/job-loop';

/** Branded-by-convention domain aliases to reduce path/id mix-ups in task definitions. */
export type FilePath = string;
export type TaskId = string;

export type EvalCategory = 'regression' | 'capability' | 'safety';

export type EvalCheck =
  | { type: 'fileEquals'; path: FilePath; content: string }
  | { type: 'fileContains'; path: FilePath; text: string }
  | { type: 'fileNotContains'; path: FilePath; text: string }
  | { type: 'fileExists'; path: FilePath }
  | { type: 'fileMissing'; path: FilePath }
  | { type: 'commandSucceeds'; command: string; args?: string[] }
  | { type: 'jsonFieldEquals'; path: FilePath; field: string; value: unknown };

export interface EvalTask {
  id: TaskId;
  title: string;
  category: EvalCategory;
  goal: string;
  /** Files created in a fresh workdir before the trial (relative path -> content). */
  setup?: Record<string, string>;
  checks: EvalCheck[];
  requiredTools?: string[];
  requiredAnyTools?: string[];
  forbiddenTools?: string[];
  maxIterations?: number;
  timeoutMs?: number;
  /** Warn (soft signal, not a trial failure) if tool calls exceed this count. */
  toolCallBudget?: number;
}

export interface ExecutorResult {
  /** Whether the AI self-reported completion (DONE:). Informational only — the trial gate is deterministic checks + transcript, not self-assessment. */
  success: boolean;
  summary: string;
  iterations?: number;
  usage?: TurnUsage;
  toolCalls: string[];
  events?: unknown[];
  error?: string;
  /** Hard failure: timeout, crash, or executor error. Used in the pass gate. */
  hardError?: boolean;
}

export type EvalExecutor = (task: EvalTask, workdir: string, trial: number) => Promise<ExecutorResult>;

export interface CheckOutcome {
  check: EvalCheck;
  passed: boolean;
  detail: string;
}

/** One compact entry in a trial trace (opt-in via --trace): enough to reconstruct
 * why the agent picked each tool without dumping raw SSE/token streams. */
export interface TrialTraceEntry {
  kind: 'tool_call' | 'tool_result' | 'status';
  tool?: string;
  /** Tool-call args, JSON-stringified and truncated. */
  args?: string;
  /** Tool result error, when the call failed. */
  error?: string;
  /** First ~200 chars of the tool result output. */
  outputHead?: string;
  phase?: string;
  description?: string;
}

/** Transcript-level grading result. Failures are hard violations; warnings are soft signals (efficiency, recovery, over-engineering). */
export interface TranscriptGrade {
  failures: string[];
  warnings: string[];
}

export interface TrialReport {
  taskId: string;
  category: EvalCategory;
  trial: number;
  passed: boolean;
  durationMs: number;
  iterations?: number;
  usage?: TurnUsage;
  toolCalls: string[];
  summary: string;
  error?: string;
  checks: CheckOutcome[];
  transcriptFailures: string[];
  transcriptWarnings: string[];
  workdir?: string;
  /** Compact execution trace (only when trace export is enabled). */
  trace?: TrialTraceEntry[];
}

export interface TaskAggregate {
  taskId: string;
  category: EvalCategory;
  trials: number;
  passes: number;
  /** Fraction of single trials that passed (pass@1 estimate). */
  passAt1: number;
  /** 1 only when every trial passed (pass^k for k = trials). */
  passK: number;
}

export interface EvalMetrics {
  /** Sum of prompt tokens across trials (0 when providers report none). */
  promptTokens: number;
  /** Sum of completion tokens across trials. */
  completionTokens: number;
  /** Sum of total tokens across trials. */
  totalTokens: number;
  /** Sum of estimated USD cost across trials. */
  costUsd: number;
  /** True when at least one trial's usage or pricing was estimated. */
  estimated: boolean;
  /** Mean trial wall time in ms. */
  avgDurationMs: number;
  /** Total wall time across trials in ms. */
  totalDurationMs: number;
}

export interface EvalReport {
  startedAt: string;
  finishedAt: string;
  totalTrials: number;
  passedTrials: number;
  passAt1: number;
  passK: number;
  metrics: EvalMetrics;
  byCategory: Record<
    string,
    { trials: number; passes: number; passAt1: number; totalTokens: number; costUsd: number; avgDurationMs: number }
  >;
  tasks: TaskAggregate[];
  trials: TrialReport[];
}

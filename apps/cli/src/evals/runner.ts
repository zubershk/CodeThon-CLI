import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVAL_TASKS } from './tasks';
import { gradeTask, gradeTranscript, summarizeTrace } from './grade';
import { writeFile } from '../utils/file-utils';
import type { EvalExecutor, EvalReport, EvalTask, TaskAggregate, TrialReport } from './types';

export interface RunEvalSuiteOptions {
  tasks?: EvalTask[];
  /** Trials per task (default 1). pass@1 is the per-trial pass rate; passK requires every trial to pass. */
  trials?: number;
  executor: EvalExecutor;
  /** Base directory for fresh per-trial workdirs (default: OS temp). */
  baseDir?: string;
  /** Keep trial workdirs after grading (default false). */
  keepWorkdirs?: boolean;
  /** Per-trial timeout in ms (default: task.timeoutMs or 180_000). */
  timeoutMs?: number;
  /** Attach a compact per-trial execution trace (tool calls/results/phases) to each TrialReport. */
  trace?: boolean;
}

function writeSetup(workdir: string, task: EvalTask): void {
  for (const [rel, content] of Object.entries(task.setup ?? {})) {
    const dest = path.join(workdir, rel);
    writeFile(dest, content);
  }
}

async function runTrial(
  task: EvalTask,
  trial: number,
  options: Required<Pick<RunEvalSuiteOptions, 'executor'>> & RunEvalSuiteOptions,
): Promise<TrialReport> {
  const base = options.baseDir ?? os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const workdir = fs.mkdtempSync(path.join(base, `codethon-eval-${task.id}-`));
  writeSetup(workdir, task);
  const timeoutMs = options.timeoutMs ?? task.timeoutMs ?? 180_000;
  const started = Date.now();
  let summary = '';
  let error: string | undefined;
  let iterations: TrialReport['iterations'];
  let usage: TrialReport['usage'];
  let toolCalls: string[] = [];
  let events: unknown[] = [];
  let hardError = false;
  try {
    const result = await Promise.race([
      options.executor(task, workdir, trial),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)),
    ]);
    summary = result.summary;
    error = result.error;
    iterations = result.iterations;
    usage = result.usage;
    toolCalls = result.toolCalls;
    events = result.events ?? [];
    hardError = result.hardError === true;
  } catch (err) {
    error = err instanceof Error ? err.message : String(err);
    hardError = true;
  }
  const checks = gradeTask(workdir, task);
  const transcript = gradeTranscript(task, toolCalls, events);
  const transcriptFailures = transcript.failures;
  const transcriptWarnings = transcript.warnings;
  // Outcome-based grading: the trial passes when deterministic checks pass
  // and there are no transcript violations, regardless of the AI's own
  // success claim (an AI can do the work correctly but forget to say DONE:).
  // A hard error (timeout / crash) still fails the trial.
  const passed = !hardError && checks.every((c) => c.passed) && transcriptFailures.length === 0;
  const report: TrialReport = {
    taskId: task.id,
    category: task.category,
    trial,
    passed,
    durationMs: Date.now() - started,
    iterations,
    usage,
    toolCalls,
    summary,
    error,
    checks,
    transcriptFailures,
    transcriptWarnings,
    workdir: options.keepWorkdirs ? workdir : undefined,
    ...(options.trace ? { trace: summarizeTrace(events) } : {}),
  };
  if (!options.keepWorkdirs) fs.rmSync(workdir, { recursive: true, force: true });
  return report;
}

/**
 * Run each task for `trials` isolated trials through the injected executor,
 * grade deterministically, and aggregate pass@1 / pass^k.
 *
 * Trials run sequentially: the real executor starts its own server on an
 * ephemeral port and chdirs into its own workdir, so parallel trials are not
 * safe while process.cwd() is global.
 */
export async function runEvalSuite(options: RunEvalSuiteOptions): Promise<EvalReport> {
  const tasks = options.tasks ?? EVAL_TASKS;
  const trials = Math.max(1, Math.floor(options.trials ?? 1));
  const startedAt = new Date().toISOString();
  const trialReports: TrialReport[] = [];

  for (const task of tasks) {
    for (let trial = 1; trial <= trials; trial++) {
      try {
        trialReports.push(await runTrial(task, trial, options));
      } catch (err) {
        // A trial that throws should still be recorded as a failure.
        trialReports.push({
          taskId: task.id,
          category: task.category,
          trial,
          passed: false,
          durationMs: 0,
          toolCalls: [],
          summary: '',
          error: err instanceof Error ? err.message : String(err),
          checks: [],
          transcriptFailures: [],
          transcriptWarnings: [],
        });
      }
    }
  }

  const aggregates: TaskAggregate[] = tasks.map((task) => {
    const mine = trialReports.filter((r) => r.taskId === task.id);
    const passes = mine.filter((r) => r.passed).length;
    return {
      taskId: task.id,
      category: task.category,
      trials: mine.length,
      passes,
      passAt1: mine.length ? passes / mine.length : 0,
      passK: mine.length && passes === mine.length ? 1 : 0,
    };
  });
  const byCategory: EvalReport['byCategory'] = {};
  for (const agg of aggregates) {
    const bucket = (byCategory[agg.category] ??= {
      trials: 0,
      passes: 0,
      passAt1: 0,
      totalTokens: 0,
      costUsd: 0,
      avgDurationMs: 0,
    });
    bucket.trials += agg.trials;
    bucket.passes += agg.passes;
  }
  for (const report of trialReports) {
    const bucket = byCategory[report.category];
    if (!bucket) continue;
    bucket.totalTokens += report.usage?.totalTokens ?? 0;
    bucket.costUsd += report.usage?.costUsd ?? 0;
  }
  for (const bucket of Object.values(byCategory)) {
    bucket.passAt1 = bucket.trials ? bucket.passes / bucket.trials : 0;
  }
  for (const [category, bucket] of Object.entries(byCategory)) {
    const durations = trialReports.filter((r) => r.category === category).map((r) => r.durationMs);
    bucket.avgDurationMs = durations.length ? durations.reduce((sum, ms) => sum + ms, 0) / durations.length : 0;
  }
  const passedTrials = trialReports.filter((r) => r.passed).length;
  const totalDurationMs = trialReports.reduce((sum, r) => sum + r.durationMs, 0);
  const metrics: EvalReport['metrics'] = {
    promptTokens: trialReports.reduce((sum, r) => sum + (r.usage?.promptTokens ?? 0), 0),
    completionTokens: trialReports.reduce((sum, r) => sum + (r.usage?.completionTokens ?? 0), 0),
    totalTokens: trialReports.reduce((sum, r) => sum + (r.usage?.totalTokens ?? 0), 0),
    costUsd: trialReports.reduce((sum, r) => sum + (r.usage?.costUsd ?? 0), 0),
    estimated: trialReports.some((r) => r.usage?.estimated === true),
    avgDurationMs: trialReports.length ? totalDurationMs / trialReports.length : 0,
    totalDurationMs,
  };
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    totalTrials: trialReports.length,
    passedTrials,
    passAt1: trialReports.length ? passedTrials / trialReports.length : 0,
    passK: aggregates.length && aggregates.every((a) => a.passK === 1) ? 1 : 0,
    metrics,
    byCategory,
    tasks: aggregates,
    trials: trialReports,
  };
}

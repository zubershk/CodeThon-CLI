import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EVAL_TASKS } from './tasks';
import { gradeTask, gradeTranscript } from './grade';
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
  /** Max concurrent trials (default 1). Each trial starts its own server and chdirs into its own workdir; since `process.cwd()` is global, concurrency > 1 requires server-side cwd isolation and is not yet safe. */
  concurrency?: number;
  /** Directory for result cache (default: <baseDir>/evals/cache). Set to undefined to disable caching. */
  cacheDir?: string;
}

function writeSetup(workdir: string, task: EvalTask): void {
  for (const [rel, content] of Object.entries(task.setup ?? {})) {
    const dest = path.join(workdir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, content);
  }
}

function taskHash(task: EvalTask): string {
  const h = crypto.createHash('sha256');
  h.update(task.id);
  h.update(task.goal);
  h.update(JSON.stringify(task.setup ?? {}));
  h.update(JSON.stringify(task.checks));
  h.update(String(task.maxIterations ?? 0));
  h.update(String(task.toolCallBudget ?? 0));
  return h.digest('hex').slice(0, 12);
}

function cachePath(cacheDir: string, taskId: string, hash: string, trial: number): string {
  return path.join(cacheDir, `${taskId}-${hash}-t${trial}.json`);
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
  };
  if (!options.keepWorkdirs) fs.rmSync(workdir, { recursive: true, force: true });
  return report;
}

/**
 * Run each task for `trials` isolated trials through the injected executor,
 * grade deterministically, and aggregate pass@1 / pass^k.
 *
 * Trials run with bounded concurrency: each trial starts its own server on an
 * ephemeral port and chdirs into its own workdir, so trials are isolated.
 * When cacheDir is set, trial results are cached by task content hash and
 * skipped on re-run if the task definition hasn't changed.
 */
export async function runEvalSuite(options: RunEvalSuiteOptions): Promise<EvalReport> {
  const tasks = options.tasks ?? EVAL_TASKS;
  const trials = Math.max(1, Math.floor(options.trials ?? 1));
  const concurrency = Math.max(1, Math.floor(options.concurrency ?? 1));
  const cacheDir = options.cacheDir;
  const startedAt = new Date().toISOString();
  const trialReports: TrialReport[] = [];

  // Build the full list of (task, trial) pairs to run.
  const jobs: Array<{ task: EvalTask; trial: number }> = [];
  for (const task of tasks) {
    for (let trial = 1; trial <= trials; trial++) {
      jobs.push({ task, trial });
    }
  }

  // Check cache for already-completed jobs.
  const pendingJobs: Array<{ task: EvalTask; trial: number }> = [];
  if (cacheDir) {
    fs.mkdirSync(cacheDir, { recursive: true });
    for (const job of jobs) {
      const hash = taskHash(job.task);
      const cpath = cachePath(cacheDir, job.task.id, hash, job.trial);
      if (fs.existsSync(cpath)) {
        try {
          const cached = JSON.parse(fs.readFileSync(cpath, 'utf-8')) as TrialReport;
          trialReports.push(cached);
          continue;
        } catch {
          // Ignore corrupt cache entries and re-run.
        }
      }
      pendingJobs.push(job);
    }
  } else {
    pendingJobs.push(...jobs);
  }

  // Run pending jobs with bounded concurrency.
  const running = new Set<Promise<void>>();
  let jobIndex = 0;
  const enqueue = (): Promise<void> => {
    if (jobIndex >= pendingJobs.length) return Promise.resolve();
    const job = pendingJobs[jobIndex++];
    const p = (async () => {
      try {
        const report = await runTrial(job.task, job.trial, options);
        trialReports.push(report);
        if (cacheDir) {
          const hash = taskHash(job.task);
          const cpath = cachePath(cacheDir, job.task.id, hash, job.trial);
          try {
            fs.writeFileSync(cpath, JSON.stringify(report, null, 2));
          } catch {
            /* ignore cache write failures */
          }
        }
      } catch (err) {
        // A trial that throws should still be recorded as a failure.
        trialReports.push({
          taskId: job.task.id,
          category: job.task.category,
          trial: job.trial,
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
    })();
    running.add(p);
    p.then(() => running.delete(p));
    return p;
  };

  // Fill the concurrency window, then drain as jobs complete.
  while (jobIndex < pendingJobs.length || running.size > 0) {
    while (jobIndex < pendingJobs.length && running.size < concurrency) {
      running.add(enqueue());
    }
    if (running.size > 0) {
      await Promise.race(running);
    } else {
      break;
    }
  }

  // Sort trials deterministically by task id, then trial number.
  trialReports.sort((a, b) => {
    if (a.taskId !== b.taskId) return a.taskId.localeCompare(b.taskId);
    return a.trial - b.trial;
  });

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
    const bucket = (byCategory[agg.category] ??= { trials: 0, passes: 0, passAt1: 0 });
    bucket.trials += agg.trials;
    bucket.passes += agg.passes;
  }
  for (const bucket of Object.values(byCategory)) {
    bucket.passAt1 = bucket.trials ? bucket.passes / bucket.trials : 0;
  }
  const passedTrials = trialReports.filter((r) => r.passed).length;
  return {
    startedAt,
    finishedAt: new Date().toISOString(),
    totalTrials: trialReports.length,
    passedTrials,
    passAt1: trialReports.length ? passedTrials / trialReports.length : 0,
    passK: aggregates.length && aggregates.every((a) => a.passK === 1) ? 1 : 0,
    byCategory,
    tasks: aggregates,
    trials: trialReports,
  };
}

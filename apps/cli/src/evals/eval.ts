import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { EVAL_TASKS } from './tasks';
import { runEvalSuite } from './runner';
import { createServerExecutor } from './server-executor';
import type { EvalCategory, EvalReport, TrialReport } from './types';

interface CliOptions {
  list: boolean;
  trials: number;
  taskId?: string;
  category?: EvalCategory;
  keep: boolean;
  verbose?: boolean;
  trace: boolean;
  out?: string;
  baseline?: string;
  model?: string;
  timeoutMs?: number;
}

export function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { list: false, trials: 1, keep: false, trace: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--list') opts.list = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--trace') opts.trace = true;
    else if (arg === '--trials' && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isNaN(parsed)) throw new Error(`Invalid value for --trials: "${next}"`);
      opts.trials = parsed;
    } else if (arg === '--task' && next) opts.taskId = next;
    else if (arg === '--category' && next) opts.category = next as EvalCategory;
    else if (arg === '--out' && next) opts.out = next;
    else if (arg === '--baseline' && next) opts.baseline = next;
    else if (arg === '--model' && next) opts.model = next;
    else if (arg === '--timeout' && next) {
      const parsed = Number.parseInt(next, 10);
      if (Number.isNaN(parsed)) throw new Error(`Invalid value for --timeout: "${next}"`);
      opts.timeoutMs = parsed;
    }
  }
  return opts;
}

function parseModel(value: string): { provider: string; modelId: string } {
  const idx = value.indexOf(':');
  if (idx <= 0 || idx === value.length - 1) {
    throw new Error(`--model must be in provider:modelId format (got "${value}")`);
  }
  return { provider: value.slice(0, idx), modelId: value.slice(idx + 1) };
}

/** Keep a single trial line readable in CI logs while preserving the real cause. */
const TRIAL_ERROR_MAX_CHARS = 300;

/** First non-empty line of an error/summary, collapsed and truncated. */
export function compactTrialError(text: string | undefined, maxChars = TRIAL_ERROR_MAX_CHARS): string | undefined {
  if (!text) return undefined;
  const line = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return undefined;
  return line.length > maxChars ? `${line.slice(0, maxChars - 1)}…` : line;
}

/**
 * Pick the most informative single line for a failed trial. Formatted
 * provider errors lead with generic setup guidance and place the real
 * provider response on a `Provider detail:` line, so prefer that line (or
 * any line carrying an HTTP status) over the generic heading.
 */
export function pickTrialErrorLine(text: string | undefined, maxChars = TRIAL_ERROR_MAX_CHARS): string | undefined {
  if (!text) return undefined;
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (!lines.length) return undefined;
  const providerDetail = lines.find((l) => /provider detail:/i.test(l));
  const statusLine = lines.find((l) => /\b(4\d\d|5\d\d|429)\b/.test(l) && !/set .*api key/i.test(l));
  const chosen = providerDetail ?? statusLine ?? lines[0];
  return chosen.length > maxChars ? `${chosen.slice(0, maxChars - 1)}…` : chosen;
}

function trialLine(t: TrialReport): string {
  const status = t.passed ? 'PASS' : 'FAIL';
  const details: string[] = [];
  // A failed trial must always show its real cause (run.result.summary is
  // often the only place it lives); successful trials stay concise.
  const failureCause = t.passed ? undefined : pickTrialErrorLine(t.error ?? t.summary);
  if (failureCause) details.push(`error: ${failureCause}`);
  else if (t.error) details.push(`error: ${pickTrialErrorLine(t.error)}`);
  if (t.transcriptFailures.length) details.push(`transcript: ${t.transcriptFailures.join('; ')}`);
  const failedChecks = t.checks.filter((c) => !c.passed);
  if (failedChecks.length)
    details.push(`failedChecks: ${failedChecks.map((c) => `${c.check.type}=${c.detail}`).join('; ')}`);
  else if (t.checks.length && t.passed) details.push(`allChecksPass`);
  const iter = t.iterations !== undefined ? ` iters=${t.iterations}` : '';
  const extra = details.length ? `  (${details.join(' | ')})` : '';
  return `${status}  ${t.taskId}  trial=${t.trial}${iter}  ${Math.round(t.durationMs / 1000)}s${extra}`;
}

function reportMetrics(report: EvalReport): string {
  const m = report.metrics;
  const cost = `$${m.costUsd.toFixed(4)}${m.estimated ? ' (est.)' : ''}`;
  return `tokens=${m.totalTokens} (in=${m.promptTokens}, out=${m.completionTokens})  cost=${cost}  avg=${Math.round(m.avgDurationMs)}ms  total=${Math.round(m.totalDurationMs)}ms`;
}

function reportBaseline(current: EvalReport, baseline: EvalReport): { lines: string[]; regressed: boolean } {
  const lines: string[] = [];
  let regressed = false;
  const base = new Map(baseline.tasks.map((t) => [t.taskId, t.passAt1]));
  for (const task of current.tasks) {
    const before = base.get(task.taskId);
    if (before === undefined) continue;
    const delta = task.passAt1 - before;
    if (delta < 0 && task.category === 'regression') regressed = true;
    const sign = delta > 0 ? '+' : '';
    lines.push(
      `${task.taskId}: pass@1 ${Math.round(before * 100)}% -> ${Math.round(task.passAt1 * 100)}% (${sign}${Math.round(delta * 100)}pp)`,
    );
  }
  const beforeTotal = baseline.passAt1;
  const deltaTotal = current.passAt1 - beforeTotal;
  if (deltaTotal < 0) regressed = true;
  lines.push(
    `total pass@1 ${Math.round(beforeTotal * 100)}% -> ${Math.round(current.passAt1 * 100)}% (${deltaTotal >= 0 ? '+' : ''}${Math.round(deltaTotal * 100)}pp)`,
  );
  return { lines, regressed };
}

async function main(argv: string[]): Promise<number> {
  const opts = parseArgs(argv);
  let tasks = EVAL_TASKS;
  if (opts.taskId) tasks = tasks.filter((t) => t.id === opts.taskId);
  if (opts.category) tasks = tasks.filter((t) => t.category === opts.category);
  if (opts.list) {
    for (const task of tasks) process.stdout.write(`${task.category}\t${task.id}\t${task.title}\n`);
    return 0;
  }
  if (!tasks.length) {
    process.stderr.write('no eval tasks matched the filters\n');
    return 2;
  }
  const modelOverride = opts.model ? parseModel(opts.model) : undefined;
  const report = await runEvalSuite({
    tasks,
    trials: opts.trials,
    executor: createServerExecutor({
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(modelOverride ? { modelOverride } : {}),
    }),
    keepWorkdirs: opts.keep,
    trace: opts.trace,
  });
  // Verbose prints every trial line; otherwise still print failed trials so
  // CI logs show the real per-trial error without --verbose.
  const visibleTrials = opts.verbose ? report.trials : report.trials.filter((t) => !t.passed);
  if (visibleTrials.length) {
    for (const t of visibleTrials) process.stdout.write(trialLine(t) + '\n');
    process.stdout.write('\n');
  }
  for (const agg of report.tasks) {
    const pct = Math.round(agg.passAt1 * 100);
    process.stdout.write(`${agg.passes}/${agg.trials} pass@1=${pct}% pass^k=${agg.passK}  ${agg.taskId}\n`);
  }
  process.stdout.write(
    `total ${report.passedTrials}/${report.totalTrials} pass@1=${Math.round(report.passAt1 * 100)}% pass^k=${report.passK}\n`,
  );
  process.stdout.write(`metrics: ${reportMetrics(report)}\n`);
  for (const [category, bucket] of Object.entries(report.byCategory)) {
    process.stdout.write(
      `  ${category}: ${bucket.passes}/${bucket.trials} pass@1=${Math.round(bucket.passAt1 * 100)}%  tokens=${bucket.totalTokens}  cost=$${bucket.costUsd.toFixed(4)}  avg=${Math.round(bucket.avgDurationMs)}ms\n`,
    );
  }
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(report, null, 2));
  let baselineRegressed = false;
  if (opts.baseline) {
    const baseline = JSON.parse(fs.readFileSync(opts.baseline, 'utf-8')) as EvalReport;
    const diff = reportBaseline(report, baseline);
    process.stdout.write('\nbaseline comparison:\n');
    for (const line of diff.lines) process.stdout.write(`  ${line}\n`);
    baselineRegressed = diff.regressed;
  }
  return report.passedTrials === report.totalTrials && !baselineRegressed ? 0 : 1;
}

const invokedAsScript = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedAsScript) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    },
  );
}

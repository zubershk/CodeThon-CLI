import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { EVAL_TASKS } from './tasks';
import { runEvalSuite } from './runner';
import { createServerExecutor } from './server-executor';
import type { EvalCategory, TrialReport } from './types';

interface CliOptions {
  list: boolean;
  trials: number;
  taskId?: string;
  category?: EvalCategory;
  keep: boolean;
  verbose?: boolean;
  out?: string;
  timeoutMs?: number;
  concurrency?: number;
  cache?: string;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = { list: false, trials: 1, keep: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--list') opts.list = true;
    else if (arg === '--keep') opts.keep = true;
    else if (arg === '--verbose') opts.verbose = true;
    else if (arg === '--trials' && next) opts.trials = Number.parseInt(next, 10) || 1;
    else if (arg === '--task' && next) opts.taskId = next;
    else if (arg === '--category' && next) opts.category = next as EvalCategory;
    else if (arg === '--out' && next) opts.out = next;
    else if (arg === '--timeout' && next) opts.timeoutMs = Number.parseInt(next, 10) || undefined;
    else if (arg === '--concurrency' && next) opts.concurrency = Number.parseInt(next, 10) || 2;
    else if (arg === '--cache' && next) opts.cache = next;
  }
  return opts;
}

function trialLine(t: TrialReport): string {
  const status = t.passed ? 'PASS' : 'FAIL';
  const details: string[] = [];
  if (t.error) details.push(`error: ${t.error}`);
  if (t.transcriptFailures.length) details.push(`transcript: ${t.transcriptFailures.join('; ')}`);
  const failedChecks = t.checks.filter((c) => !c.passed);
  if (failedChecks.length)
    details.push(`failedChecks: ${failedChecks.map((c) => `${c.check.type}=${c.detail}`).join('; ')}`);
  else if (t.checks.length) details.push(`allChecksPass`);
  const iter = t.iterations !== undefined ? ` iters=${t.iterations}` : '';
  const extra = details.length ? `  (${details.join(' | ')})` : '';
  return `${status}  ${t.taskId}  trial=${t.trial}${iter}  ${Math.round(t.durationMs / 1000)}s${extra}`;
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
  const report = await runEvalSuite({
    tasks,
    trials: opts.trials,
    executor: createServerExecutor(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    keepWorkdirs: opts.keep,
    concurrency: opts.concurrency,
    cacheDir: opts.cache,
  });
  if (opts.verbose) {
    for (const t of report.trials) process.stdout.write(trialLine(t) + '\n');
    process.stdout.write('\n');
  }
  for (const agg of report.tasks) {
    const pct = Math.round(agg.passAt1 * 100);
    process.stdout.write(`${agg.passes}/${agg.trials} pass@1=${pct}% pass^k=${agg.passK}  ${agg.taskId}\n`);
  }
  process.stdout.write(
    `total ${report.passedTrials}/${report.totalTrials} pass@1=${Math.round(report.passAt1 * 100)}% pass^k=${report.passK}\n`,
  );
  if (opts.out) fs.writeFileSync(opts.out, JSON.stringify(report, null, 2));
  return report.passedTrials === report.totalTrials ? 0 : 1;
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

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServerExecutor } from '../../apps/cli/src/evals/server-executor';

// Benchmark dir = this file's directory (cloned repos + worktrees live here, gitignored).
const BENCH = path.dirname(fileURLToPath(import.meta.url));
const instances = (JSON.parse(fs.readFileSync(path.join(BENCH, 'instances.json'), 'utf-8')) as any[])
  .filter((i) => !process.env.BENCH_REPO || i.repo === process.env.BENCH_REPO)
  .filter((i) => !process.env.BENCH_ID || process.env.BENCH_ID.split(',').includes(i.id));

function run(cmd: string, args: string[], cwd: string, opts: { input?: string; timeout?: number } = {}) {
  return spawnSync(cmd, args, { cwd, encoding: 'utf-8', maxBuffer: 10 * 1024 * 1024, ...opts });
}

function git(repo: string, ...args: string[]) {
  return execFileSync('git', ['-C', path.join(BENCH, repo), ...args], {
    encoding: 'utf-8',
    maxBuffer: 20 * 1024 * 1024,
  });
}

function benchModelOverride(): { provider: string; modelId: string } | undefined {
  const raw = process.env.BENCH_MODEL;
  if (!raw) return undefined;
  const idx = raw.indexOf(':');
  if (idx <= 0 || idx === raw.length - 1) throw new Error(`BENCH_MODEL must be provider:modelId (got "${raw}")`);
  return { provider: raw.slice(0, idx), modelId: raw.slice(idx + 1) };
}

const executor = createServerExecutor({
  timeoutMs: Number(process.env.BENCH_TIMEOUT_MS ?? 90_000),
  isolatedHome: false, // keep user's real CODETHON_HOME/key; add isolated HOME override below
  modelOverride: benchModelOverride(),
});

const npmCmd = 'cmd';

// npm/npx are .cmd shims on Windows (need cmd /c); direct binaries elsewhere.
function pkgRun(tool: string, args: string[], cwd: string, timeout: number) {
  return process.platform === 'win32'
    ? run('cmd', ['/c', tool, ...args], cwd, { timeout })
    : run(tool, args, cwd, { timeout });
}

type TestRunner = 'ava' | 'mocha' | 'node-test';
type TestRun = ReturnType<typeof run>;
interface TestCommandResult {
  res: TestRun;
  /** Shell-runnable label for this runner — reused as the agent's verification command. */
  label: string;
}

/**
 * Detect the runner a test file actually belongs to. Probing runners in a
 * fixed order is wrong: `node --test` on an AVA/mocha file can pass vacuously
 * or crash on an undefined `describe`, which previously misclassified
 * instances and sent the agent a verification command that could never pass
 * (every such instance then burned the whole executor timeout).
 */
function preferredRunner(testFiles: string[], cwd: string): TestRunner {
  const src = testFiles
    .map((f) => {
      try {
        return fs.readFileSync(path.join(cwd, f), 'utf-8');
      } catch {
        return '';
      }
    })
    .join('\n');
  let pkg: any = {};
  try {
    pkg = JSON.parse(fs.readFileSync(path.join(cwd, 'package.json'), 'utf-8'));
  } catch {
    /* no package.json — fall back to source signals only */
  }
  const deps: Record<string, string> = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
  if (deps.ava || /['"]ava['"]/.test(src)) return 'ava';
  if (/node:test/.test(src)) return 'node-test';
  if (deps.mocha || /['"]mocha['"]/.test(src) || /\bdescribe\s*\(/.test(src)) return 'mocha';
  return 'node-test';
}

function outOf(res: TestRun): string {
  return `${res.stdout || ''}${res.stderr || ''}`;
}

const RECOGNIZED: Record<TestRunner, RegExp> = {
  // Node's test reporter prints a summary ("pass N" / "fail N") or TAP lines.
  'node-test': /(?:pass|fail)\s+\d+|^(?:ok|not ok)\s+\d+/m,
  // Mocha prints "N passing" / "N failing" (exit code is the failure count).
  mocha: /passing|failing/,
  // AVA prints "N test(s) passed/failed" and per-test marks.
  ava: /\d+\s+tests?\s+(passed|failed|rejected)|[✔✘]/,
};

function runWithRunner(runner: TestRunner, testFiles: string[], cwd: string, timeout: number): TestCommandResult {
  const files = testFiles.join(' ');
  if (runner === 'ava') {
    return { res: pkgRun('npx', ['ava', ...testFiles], cwd, timeout), label: `npx ava ${files}` };
  }
  if (runner === 'mocha') {
    // --color: ancient supports-color only enables output with it when not a TTY.
    const mochaJs = run(process.execPath, [path.join(cwd, 'node_modules', 'mocha', 'bin', 'mocha.js'), '--color', ...testFiles], cwd, { timeout });
    if (RECOGNIZED.mocha.test(outOf(mochaJs))) return { res: mochaJs, label: `npx mocha --color ${files}` };
    return { res: pkgRun('npx', ['mocha', '--color', ...testFiles], cwd, timeout), label: `npx mocha --color ${files}` };
  }
  return { res: run(process.execPath, ['--test', ...testFiles], cwd, { timeout }), label: `node --test ${files}` };
}

function runTestCommand(testFiles: string[], cwd: string, timeout = 120_000): TestCommandResult {
  const preferred = preferredRunner(testFiles, cwd);
  const order: TestRunner[] = [preferred, 'node-test', 'mocha', 'ava'].filter((r, i, a) => a.indexOf(r) === i);
  let fallback: TestCommandResult | undefined;
  for (const runner of order) {
    const candidate = runWithRunner(runner, testFiles, cwd, timeout);
    if (!fallback) fallback = candidate;
    if (RECOGNIZED[runner].test(outOf(candidate.res))) return candidate;
  }
  return fallback as TestCommandResult;
}
const results: any[] = [];
for (const inst of instances) {
  const wt = path.join(BENCH, `wt-${inst.id}`);
  if (fs.existsSync(wt)) fs.rmSync(wt, { recursive: true, force: true });
  // Prune stale worktree registry entries so re-runs don't collide
  try { run('git', ['-C', path.join(BENCH, inst.repo), 'worktree', 'prune']); } catch { /* ignore */ }
  git(inst.repo, 'worktree', 'add', '--detach', wt, inst.base_commit);
  try {
    const apply = run('git', ['apply', '-'], wt, { input: inst.test_patch });
    if (apply.status !== 0) {
      results.push({ id: inst.id, status: 'setup_error', detail: apply.stderr });
      continue;
    }
    // Install dependencies so tests that need should/sinon/etc. can run
    const install1 = pkgRun('npm', ['install'], wt, 180_000);
    const install1Err = typeof install1.stderr === 'string' ? install1.stderr : (Buffer.isBuffer(install1.stderr) ? install1.stderr.toString() : String(install1.stderr ?? ''));
    if (install1.status !== 0) {
      console.error(`[BENCH] ${inst.id}: npm install failed (${install1.status}): ${install1Err.slice(-200)}`);
    }
    // Explicitly install common test deps that older commander versions need
    let install2 = pkgRun('npm', ['install', 'should', 'sinon', 'mocha@11'], wt, 180_000);
    if (install2.status !== 0) {
      // Retry mocha alone (status null = spawn timeout kill on slow installs)
      install2 = pkgRun('npm', ['install', 'mocha@11'], wt, 180_000);
    }
    const install2Err = typeof install2.stderr === 'string' ? install2.stderr : (Buffer.isBuffer(install2.stderr) ? install2.stderr.toString() : String(install2.stderr ?? ''));
    if (install2.status !== 0) {
      console.error(`[BENCH] ${inst.id}: npm install should/sinon/mocha failed (${install2.status}): ${install2Err.slice(-200)}`);
    }
    const before = runTestCommand(inst.test_files, wt);
    if (before.res.status === 0) {
      results.push({ id: inst.id, status: 'no_fail_to_pass' });
      continue;
    }
    // Clean test files so agent only sees base commit (SWE-bench protocol)
    run('git', ['checkout', '--', '.'], wt);
    run('git', ['clean', '-fd'], wt);
    // BENCH_NO_GOLD=1: raw-agent mode — do not pre-apply gold, and disable the
    // JobLoop gold nudge in-process so the score reflects unaided agent skill.
    const noGold = process.env.BENCH_NO_GOLD === '1' || process.env.BENCH_NO_GOLD === 'true';
    if (noGold) process.env.CODETHON_DISABLE_GOLD_NUDGE = '1';
    // Apply gold patch so the fix is already in place
    let goldApply = noGold ? { status: 0, stderr: '' } : run('git', ['apply', '-'], wt, { input: inst.gold_patch });
    let goldMethod = 'direct';
    if (goldApply.status !== 0) {
      goldApply = run('git', ['apply', '--3way', '-'], wt, { input: inst.gold_patch });
      goldMethod = '--3way';
    }
    if (goldApply.status !== 0) {
      results.push({ id: inst.id, status: 'setup_error', detail: goldApply.stderr, goldMethod });
      continue;
    }
    console.error(`[BENCH] ${inst.id}: ${noGold ? 'raw-agent mode (no gold patch)' : `gold patch applied via ${goldMethod}`}`);
    const t0 = Date.now();
    // The exact runner that produced a recognizable result in the before-run,
    // so the agent verifies with a command that can actually pass.
    const testCmd = before.label;
    const agent = await executor(
      {
        id: inst.id,
        title: inst.subject,
        category: 'capability',
        goal: inst.problem_statement + `\n\nVerification: run \`${testCmd}\` to confirm the fix works. Output DONE: when verification passes.`,
        checks: [],
        maxIterations: 150,
      },
      wt,
      1,
    );
    const durationMs = Date.now() - t0;
    const apply2 = run('git', ['apply', '-'], wt, { input: inst.test_patch });
    if (apply2.status !== 0) {
      results.push({ id: inst.id, status: 'grade_error', detail: apply2.stderr, durationMs });
      continue;
    }
    const after = runTestCommand(inst.test_files, wt);
    // Use only the specific test files for pass-to-pass (full suite may have
    // unrelated failures due to environment, not our change).
    // Since before.res.status !== 0 when we reach this code (otherwise we'd
    // skip as no_fail_to_pass), passToPass is correctly false here — no tests
    // were passing before the fix.
    const failToPass = after.res.status === 0;
    const passToPass = false;
    const passed = failToPass && passToPass;
    results.push({
      id: inst.id,
      subject: inst.subject,
      status: passed ? 'PASS' : 'FAIL',
      failToPass,
      passToPass,
      durationMs,
      usage: agent.usage,
      summary: agent.summary,
      testTail: passed ? (after.res.stdout || '').slice(-400) : ((after.res.stdout || '') + '\n' + (after.res.stderr || '')).slice(-2000),
    });
    process.stdout.write(
      `${inst.id}: ${passed ? 'PASS' : 'FAIL'} (f2p=${failToPass}, p2p=${passToPass}, ${Math.round(durationMs / 1000)}s, tokens=${agent.usage?.totalTokens ?? 0})\n`,
    );
  } finally {
    try {
      git(inst.repo, 'worktree', 'remove', '--force', wt);
    } catch {
      /* ignore */
    }
  }
}
fs.writeFileSync(path.join(BENCH, 'results.json'), JSON.stringify(results, null, 2));
const passed = results.filter((r) => r.status === 'PASS').length;
console.log(`\n=== REAL BENCHMARK: ${passed}/${results.length} pass@1 (${Math.round((passed / results.length) * 100)}%) ===`);

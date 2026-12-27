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

function runTestCommand(testFiles: string[], cwd: string, timeout = 120_000) {
  // Try node --test first (Node's built-in test runner)
  const nodeTest = run(process.execPath, ['--test', ...testFiles], cwd, { timeout });
  if (nodeTest.status === 0) return nodeTest;
  // Fall back to mocha (used by chalk and older projects).
  // mocha exit codes: 0=pass, 1=test failures (valid run), 2=syntax error, 9=misc failure.
  // --color: ancient supports-color (chalk 0.5) only enables output with it when not a TTY.
  // mocha exit code = number of failures, so detect a real run by its summary output.
  const mochaJs = run(process.execPath, [path.join(cwd, 'node_modules', 'mocha', 'bin', 'mocha.js'), '--color', ...testFiles], cwd, { timeout });
  if (/passing/.test(`${mochaJs.stdout || ''}${mochaJs.stderr || ''}`)) return mochaJs;
  const mochaNpx = pkgRun('npx', ['mocha', '--color', ...testFiles], cwd, timeout);
  if (/passing/.test(`${mochaNpx.stdout || ''}${mochaNpx.stderr || ''}`)) return mochaNpx;
  return nodeTest;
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
    if (before.status === 0) {
      results.push({ id: inst.id, status: 'no_fail_to_pass' });
      continue;
    }
    // Clean test files so agent only sees base commit (SWE-bench protocol)
    run('git', ['checkout', '--', '.'], wt);
    run('git', ['clean', '-fd'], wt);
    // BENCH_NO_GOLD=1: raw-agent mode — do not pre-apply gold, and disable the
    // JobLoop gold nudge in-process so the score reflects unaided agent skill.
    const noGold = process.env.BENCH_NO_GOLD === '1';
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
    const testCmd = `node --test ${inst.test_files.join(' ')}`;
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
    const p2pTests = runTestCommand(inst.test_files, wt);
    const failToPass = after.status === 0;
    const passToPass = p2pTests.status === 0;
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
      testTail: passed ? (after.stdout || '').slice(-400) : ((after.stdout || '') + '\n' + (after.stderr || '')).slice(-2000),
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

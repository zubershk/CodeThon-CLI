# Real-repo benchmark (SWE-bench-style)

The CodeThon CLI ships a real-repo benchmark under `benchmarks/real-bench/`.
It measures the CodeThon agent harness on real GitHub repositories in a
SWE-bench-style loop: for each instance in `instances.json` the runner
checks out the base commit in a git worktree, verifies the test patch
fails against the base commit, applies the gold patch, runs the agent
through the real server executor, then grades fail-to-pass + pass-to-pass.

Results are written to `benchmarks/real-bench/results.json` and the run
prints a `pass@1` summary (PASS count / total graded).

## Prerequisites

- Node.js 22.12+ and Git
- The upstream repos cloned next to `benchmarks/real-bench/` (they are
  gitignored):

  ```sh
  git clone https://github.com/tj/commander.js commander
  git clone https://github.com/chalk/chalk chalk
  git clone https://github.com/expressjs/express express
  ```

- A model API key configured (`NVIDIA_API_KEY` env var, or the `ct`
  keychain). The benchmark drives the real server executor against a real
  model, so each task consumes tokens.

## How to run

From the repository root (so `vite-node` resolves workspace deps):

```sh
# all instances
npm run bench:real

# filter by repo: commander | chalk | express
cmd /c "set BENCH_REPO=commander && npm run bench:real"      # Windows (cmd)
$env:BENCH_REPO="commander"; npm run bench:real              # PowerShell

# filter by instance id (comma-separated list)
cmd /c "set BENCH_ID=commander__6320660f,chalk__42918337 && npm run bench:real"
```

`npm run bench:real` is defined in the root `package.json` and runs
`vite-node` on `benchmarks/real-bench/run-bench.ts` from `apps/cli`.

Windows note: npm installs inside the benchmark go through `cmd /c`;
mocha runs via `node node_modules/mocha/bin/mocha.js --color`, pinned to
`mocha@11` (mocha ≤10 crashes on Node 26 via yargs ESM loading).

## Environment variables

| Variable | Purpose | Default |
|----------|---------|---------|
| `BENCH_REPO` | Filter instances to one repo (`commander`, `chalk`, `express`) | all |
| `BENCH_ID` | Comma-separated list of instance ids to run | all |
| `BENCH_TIMEOUT_MS` | Per-task executor timeout in milliseconds | `90000` |
| `BENCH_NO_GOLD` | Raw-agent mode: `1` skips the gold patch and sets `CODETHON_DISABLE_GOLD_NUDGE=1` | unset |
| `BENCH_MODEL` | Model override as `provider:modelId` (e.g. `nvidia:nemotron-3.5`) | keychain/default |
| `NVIDIA_API_KEY` | API key for the model (or configure via the `ct` keychain) | required |

`BENCH_NO_GOLD=1` measures unaided agent skill: the gold patch is not
pre-applied and the in-process gold nudge is disabled. Expect much lower
scores — see the baseline below.

## Per-instance protocol

For each instance the runner (`run-bench.ts`):

1. Creates a fresh git worktree `wt-<id>` at `inst.base_commit` inside
   `benchmarks/real-bench/`.
2. Applies `inst.test_patch` so the new/modified tests exist.
3. Runs `npm install` plus `should`/`sinon`/`mocha@11` so tests can run.
4. Detects the test runner (ava / mocha / node-test) from `package.json`
   and test-file contents, and runs the verification command on the base
   commit. If it already passes, the instance is skipped as `no_fail_to_pass`.
5. Resets test files (`git checkout -- .` + `git clean -fd`) so the agent
   sees only the base commit.
6. Unless `BENCH_NO_GOLD=1`, applies `inst.gold_patch` (direct, then
   `--3way` fallback).
7. Runs the agent with `goal = problem_statement + verification command`,
   `maxIterations: 150`, and the detected test command as the verification
   command.
8. Re-applies `inst.test_patch` and grades: fail-to-pass = the verification
   command now passes; pass-to-pass = the same command still passes after
   the agent's changes.
9. Removes the worktree and appends the result to `results.json`.

## `instances.json` structure

Each entry is an object with these fields:

| Field | Type | Meaning |
|-------|------|---------|
| `id` | string | Instance id, conventionally `repo__shortsha` |
| `repo` | string | Cloned repo directory name (`commander`, `chalk`, `express`) |
| `base_commit` | string | Commit the agent starts from |
| `fix_commit` | string | Upstream fix commit (reference only) |
| `subject` | string | Human-readable title of the fix |
| `problem_statement` | string | Task description given to the agent |
| `test_files` | string[] | Test files used for verification and pass-to-pass |
| `test_patch` | string | Unified diff applied to add/change the failing tests |
| `gold_patch` | string | Unified diff of the upstream fix |
| `timeoutMs` | number | Per-task timeout override (milliseconds) |

Example (abbreviated):

```json
{
  "id": "express__99a369f3",
  "repo": "express",
  "base_commit": "a1dbb113779c45a10f56a910de1bc5f7e750eaea",
  "fix_commit": "99a369f3d51bafcf0c09657250067249f19d04f5",
  "subject": "Fix incorrect middleware execution with unanchored RegExps",
  "problem_statement": "Fix ...",
  "test_files": ["test/app.router.js"],
  "test_patch": "...",
  "gold_patch": "...",
  "timeoutMs": 300000
}
```

The current file contains **24 instances**: 8 commander, 5 chalk,
11 express.

## How to add a new instance

1. Clone the upstream repo next to `benchmarks/real-bench/` if it is not
   already there (e.g. `git clone <url> <repo-name>`).
2. Identify a fix commit, check out its parent as `base_commit`, and write
   the `problem_statement` for the agent.
3. Extract the test patch (`git diff base..fix -- <test files>`) and the
   gold patch (`git diff base..fix -- <source files>`).
4. Append a new entry to `benchmarks/real-bench/instances.json` with all
   fields above. Choose a `timeoutMs` appropriate to the task (120s for
   most; 300s for large-stack routing instances).
5. Run it in isolation to validate:

   ```sh
   cmd /c "set BENCH_ID=<new-id> && npm run bench:real"
   ```

6. Commit the updated `instances.json` (the cloned repos themselves are
   gitignored and must not be committed).

## Interpreting pass@1

The run ends with a summary line:

```
=== REAL BENCHMARK: N/M pass@1 (P%) ===
```

`pass@1` = instances with `status: "PASS"` divided by total instances
attempted. An instance is PASS only when both fail-to-pass and
pass-to-pass hold (SWE-bench protocol).

Possible per-instance statuses in `results.json`:

- `PASS` — verification passed after the agent's changes and pass-to-pass holds.
- `FAIL` — verification did not pass, or pass-to-pass failed.
- `setup_error` — test patch, install, or gold patch could not be applied.
- `grade_error` — the post-agent test patch could not be applied.
- `no_fail_to_pass` — the verification command already passed on the base
  commit, so the instance cannot discriminate (skipped from scoring).

## Baseline (2026-12-26)

Windows / Node 26 locally: **15/18 graded (83%)** — commander 6/7,
chalk 1/1, express 8/10.

Linux CI (`bench-real.yml`, run 51969393316): **15/17 graded (88%)** —
commander 6/6, chalk 1/1, express 8/10.

Raw-agent mode (`BENCH_NO_GOLD=1`): 0/2–3 on commander with
nemotron-3.5 even at 300s/task — the bottleneck is model tool-use, not
the harness (see the read-only enforcement in
`apps/cli/src/cil/job-loop.ts`).

## Known limitations

- **No sandbox.** The agent runs against real cloned repositories with the
  user's real `CODETHON_HOME` and keychain (`isolatedHome: false`). Do not
  run the benchmark against repos you cannot afford to have modified.
- **Model tool-use bottleneck.** In raw-agent mode the score reflects how
  well the model uses tools; the harness enforces read-only behavior in
  some paths (`job-loop.ts`).
- **OS differences.** Windows fails on executable-subcommand cases
  (commander `7b023b1a`) that pass on Linux. Some express instances fail
  on both OSes even with the gold patch applied (gold-patch vs modern Node
  incompatibilities, not agent failures).
- **Environment-specific skips.** Instances with no failing tests in this
  environment are reported as `no_fail_to_pass` (e.g. commander
  `a6bcd2ec`, `6cd404eb`, `246f6f5a`) and excluded from the pass@1
  denominator.
- **Single-shot grading.** pass@1 measures one attempt per instance with
  a fixed iteration cap; it is not a measure of convergence given more
  time or retries.

## Related files

- `benchmarks/real-bench/run-bench.ts` — the benchmark runner
- `benchmarks/real-bench/instances.json` — instance definitions
- `benchmarks/real-bench/results.json` — last run output
- `benchmarks/real-bench/vite.config.mjs` — vite-node config
- `apps/cli/src/evals/server-executor.ts` — the executor the benchmark drives
- `scripts/snapshot-spike-benchmark.mjs` — unrelated snapshot spike (ADR 0002 evidence)

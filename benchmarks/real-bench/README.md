# Real-repo benchmark (SWE-bench-style)

Measures the CodeThon agent harness on real GitHub repos: for each instance in
`instances.json` the runner checks out the base commit in a git worktree,
verifies the test patch fails, pre-applies the gold patch, runs the agent
through the real server executor, then grades fail-to-pass + pass-to-pass.

## Setup (one time)

Clone the upstream repos next to this file (gitignored):

```sh
git clone https://github.com/tj/commander.js commander
git clone https://github.com/chalk/chalk chalk
git clone https://github.com/expressjs/express express
```

## Run

From `apps/cli` (so `vite-node` resolves workspace deps), with a model API key
configured (`NVIDIA_API_KEY` env or the ct keychain):

```sh
# all 20 instances
npm run bench:real

# filter: BENCH_REPO=commander|chalk|express, BENCH_ID=id1,id2
```

Windows note: npm installs go through `cmd /c`, mocha runs via
`node node_modules/mocha/bin/mocha.js --color`, pinned to `mocha@11`
(mocha ≤10 crashes on Node 26 via yargs ESM loading).

## Baseline (Windows, Node 26, 2026-12-26)

15/18 graded pass@1 (83%): commander 6/7, chalk 1/1, express 8/10.
Excluded/failing for env reasons even with the gold patch applied:
commander `7b023b1a` (Windows executable subcommands), express `4d713d2b`,
`99a369f3`; `6cd404eb` + `246f6f5a` are `no_fail_to_pass` on this env.

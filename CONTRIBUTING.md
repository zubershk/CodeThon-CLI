# Contributing

CodeThon CLI should be easy to run from source, easy to package, and honest about what works from a global npm install.

## Local Setup

```bash
git clone https://github.com/zubershk/CodeThon-CLI
cd CodeThon-CLI
npm install
npm run build
node apps/cli/dist/index.js help
```

The repo is an npm-workspaces monorepo: one install at the root covers
`apps/cli` (hoisted `node_modules`, single root lockfile). There is no
second install inside `apps/cli`. The website in `website/` is a separate
app with its own lockfile and is not installed by the root install.

## Required Checks

Run these before opening a pull request:

```bash
npm run typecheck        # src + tests
npm run lint             # oxlint --deny-warnings
npm run format:check     # prettier (run `npm run format` in apps/cli to fix)
npm test
npm run test:coverage    # v8 coverage with ratchet thresholds (apps/cli)
npm run build
npm run smoke
cd apps/cli && npm pack --dry-run   # runs the full prepack gate
```

Root scripts delegate to `apps/cli`. CI enforces the same chain on every
PR (plus a tarball install-smoke job and a Windows behavioural-e2e step).

## Issue-First Workflow

Every change starts as a GitHub issue and lands as one small, linked PR (see
`.github/pull_request_template.md`). The phased program is tracked in
[`docs/ROADMAP.md`](docs/ROADMAP.md) with findings in
[`docs/audit/2026-12-12-findings.md`](docs/audit/2026-12-12-findings.md).

1. Open an issue first (bug or feature-improvement template) stating the
   problem with evidence (`file:line`), the proposed solution, and acceptance
   criteria. No issue → no code change.
2. Branch from `main`: `<type>/<issue>-<slug>` (e.g. `fix/9-hermetic-config-home`).
3. One issue per PR. Keep PRs small and single-purpose; multiple PRs per
   phase are expected and preferred over one large PR.
4. The PR description must state Problem → Solution → Scope → Verification →
   Risks, and link the issue (`Fixes #<n>`).
5. Run the Required Checks below in the PR (docs-only PRs state the docs
   checks performed instead). Add or update tests when behaviour changes.
6. No direct pushes to `main`. Maintainers merge after review; update docs in
   the same PR as the behaviour they describe.

Agent-private guidance (`AGENTS.md`) is local-only and gitignored; never
commit it, `.env`, or built output.

## Package Check

The npm package should contain only the built CLI, README, and license.

```bash
cd apps/cli
npm pack --dry-run
```

## CLI Product Rules

- README examples must work from `npm install -g codethon-cli`.
- Prefer command aliases over breaking documented workflows.
- Keep Windows output scrollback-safe unless a terminal mode is proven stable.
- Do not silently switch providers or models when a user is setting up a project.
- Store secrets through `ct auth add`; do not ask npm users to edit repository files.
- AI-powered commands must fail fast with setup guidance when no provider is configured.

## Code Style

- Keep changes scoped.
- Prefer existing helpers in `src/utils`, `src/cil`, and `src/commands`.
- Formatting/lint are machine-gated (`.prettierrc.json`, `.oxlintrc.json`
  in `apps/cli`): run `npm run format` there before committing; do not
  hand-fight the formatter in review.
- Add or update tests when behavior changes. Coverage thresholds are a
  ratchet — raise them as coverage grows, never lower silently.
- Do not add new runtime dependencies unless the UX or safety gain is clear.

## Startup Performance

Cold start is a product feature: `ct --version`, `ct --help`, and opening the
REPL must not pay for command graphs or interactive libraries.

- Import heavy modules (`src/commands/*` graphs, provider SDKs, interactive UI
  libraries) **inside the code path that needs them**, through the shared
  helper: `const loadX = lazy(() => import('./x'))` from `src/utils/lazy.ts`.
- Keep top-level imports in entry modules (`src/index.ts`,
  `src/commands/repl.ts`) to what runs before argument parsing.
- `--version`/`--help` must never load provider config or prompt libraries;
  guard any provider-info rendering behind a real-command check.
- The build uses chunk splitting (`tsup.config.ts`) so lazily imported code
  stays out of the startup chunks; the npm package ships all of `dist/`.
- Measure before and after (`node --cpu-prof`, summarized with
  `scripts/cpu-profile-summary.mjs <dir>`), and put the numbers in the PR.

## Agent Eval Harness

`apps/cli/src/evals/` implements a Codex/Claude-style evaluation harness:
a task bank of 15 tasks split across `regression` (6), `capability` (6),
and `safety` (2) — including SWE-bench-style multi-file repo fixtures —
graded deterministically on the real server path
(`startServer` + `createClient` POST `/execute`, SSE transcript, poll
`/runs/:id`). Grading checks files, commands, and JSON fields plus
required/forbidden tool use — never the AI's self-reported success.

```bash
cd apps/cli
npm run eval
npm run eval -- --category regression --trials 2
npm run eval -- --category capability --trials 1 --verbose
npm run eval -- --model openai:gpt-4o-mini
npm run eval -- --out report.json --baseline main-report.json
```

The `--` separator is required so npm forwards eval flags to the Node CLI.

Metrics reported: pass@1, pass^k, prompt/completion/total tokens, USD
cost, and average/total trial latency. Use `--baseline <report.json>` to
compare against a saved `main` report; a regression in any regression
task or in total pass@1 exits non-zero.

CI runs the `eval` job when the `NVIDIA_API_KEY` repository secret is
set. Regression, safety, and capability suites are currently
non-blocking (`continue-on-error`; safety is informational until a clean
real-key run is stable). The job uploads `eval-regression-report` so
future PRs can compare against the most recent `main` run that produced
that artifact.

## Release Checklist

1. `npm run typecheck`
2. `npm run lint`
3. `npm run format:check`
4. `npm test`
5. `npm run test:coverage` (in `apps/cli`)
6. `npm run build`
7. `npm run smoke`
8. `cd apps/cli && npm pack --dry-run`
9. Test `node apps/cli/dist/index.js` in PowerShell and a Unix-like shell.

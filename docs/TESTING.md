# Testing layers

How CodeThon is tested without burning tokens or wrecking the host machine,
mapped to the four layers you need for a CLI coding agent.

## 1. Unit / tool-loop (deterministic, no network)

Mocked LLM providers (`vi.mock` of `src/llm/index`) drive the real JobLoop:
tool parsing, retries, error wrapping, image degradation, prompt-cache
options. Run: `npm test` in `apps/cli` (982+ tests, ~3 min).

Key seams:

- `__tests__/ai-sdk-provider.test.ts`, `provider-events.test.ts` — AI SDK
  mapping, stream events, retryable-error classification.
- `__tests__/layered-config.test.ts`, `media-reads.test.ts`,
  `worktree-tools.test.ts`, `acceptance-budgets.test.ts` — JobLoop end-to-end
  with scripted turns (including the execution-ledger completion rules).
- `__tests__/esm-require-guard.test.ts` — fails if a dynamic `require()`
  creeps back into `src/**` (those crash the ESM dist build).

## 2. TUI / terminal (real PTY)

`__tests__/pty-smoke.test.ts` spawns the built CLI under a real pseudo-
terminal via node-pty: version banner, resize survival (no alt-screen
repaints), bracketed-paste behavior. Gated by `CODETHON_PTY_TESTS=1`;
node-pty is installed ad hoc (`--no-save`) so `npm ci` stays native-free.

- Local: `npm i --no-save node-pty && npm run build && CODETHON_PTY_TESTS=1 npx vitest run __tests__/pty-smoke.test.ts`
- CI: runs on the ubuntu + Node 22 cell of the PR-gated CLI job, plus the
  manual advisory workflow `.github/workflows/pty-smoke.yml`.
- Approval/steering flows are covered in-process by `fake-terminal.test.ts`.

## 3. Evals & tracing (real model, graded deterministically)

`npm run eval` (`apps/cli/src/evals/`) runs tasks through the real
server-executor path (actual HTTP server + SSE), then grades with
deterministic file/command/JSON checks plus transcript rules
(required/forbidden tools, recovery, budgets):

```sh
npm run eval -- --category regression --trials 2   # CI regression suite (non-blocking)
npm run eval -- --category capability --trials 1   # report-only hill-to-climb
npm run eval -- --task <id> --trace --out report.json
```

The `--` separator is required so npm forwards the flags to the eval CLI.

- `--trace` attaches a compact per-trial trace (tool calls with truncated
  args, tool results, phase transitions) to the JSON report — enough to see
  why the agent picked a tool without dumping raw SSE/token streams.
- `--baseline <report.json>` diffs pass@1 per task and fails on regression
  category drops.
- Session/transcript export for interactive runs: `__tests__/transcript-export.test.ts`.

Not adopted: external tracing platforms (Langfuse/Phoenix) and VCR-style
HTTP record/replay — the mocked-provider seams above cover the tool loop
deterministically, and eval reports carry cost/token/latency metrics.
Revisit if multi-provider trace aggregation becomes a need.

## 4. Real-repo benchmark (ephemeral worktrees)

`benchmarks/real-bench/` is a SWE-bench-style harness: per instance it
checks out the base commit in a disposable git worktree, verifies the test
patch fails, pre-applies the gold patch, runs the agent, then re-applies the
test patch and grades fail-to-pass + pass-to-pass. Worktrees are removed
after each instance; eval-suite trials likewise use fresh temp dirs.

- Local: `npm run bench:real` (see `benchmarks/real-bench/README.md`;
  `BENCH_REPO`/`BENCH_ID` filters, `BENCH_NO_GOLD=1` for raw-agent mode).
- CI: `.github/workflows/bench-real.yml` (manual dispatch, per-repo matrix
  on ubuntu-latest — also the persistent baseline record).

Not adopted: Docker/Testcontainers/E2B sandboxes. Local temp workdirs +
ephemeral CI VMs were sufficient for this harness's threat model (test
clones of public repos); revisit if running untrusted instance code
becomes necessary.

## Architecture pillars audit (2026-12-26)

Against the five-pillar comparison with Claude Code / Codex CLI:

| Pillar | Present | Gap |
|--------|---------|-----|
| Context & retrieval | Auto-compaction (`ContextManager`), AGENTS.md/CLAUDE.md loader with nested discovery, `read_file` offsets + line numbers, ripgrep-backed search | — |
| Tooling & edits | Exact unique-match `edit_file` + patch hunks, format-on-edit, background commands with timeouts/output caps | Diagnostics auto-run now defaults on when checks are explicitly configured (implicit tsconfig checks stay opt-in) |
| UX & terminal | Ask mode + saved approval rules, plan/build/custom presets via Tab cycling (Shift+Tab alias), slash commands (`/init`, `/diff`, `/undo`, `/compact` via ACP), Ctrl+C mid-stream abort, `@agent` mentions | `@file` mentions only just landed (REPL + ACP expansion) |
| Security & sandboxing | Git shadow snapshots for `/undo`, approval policies + permission rules, localhost-only server | No OS-level sandbox (Seatbelt/Landlock/bubblewrap) — commands run unsandboxed on the host by design decision, not yet implemented |
| Extensibility | MCP client (stdio + HTTP routes), `task` subagent delegation with isolated context | — |

`/init` now also scaffolds `AGENTS.md` from the questionnaire answers
(never clobbering an existing AGENTS.md/CLAUDE.md).

# ADR 0007: Incremental extraction from god files

- Status: Accepted (incremental; no slice landed yet)
- Date: 2026-12-19

## Context

A repository audit (2026-12) measured both size and churn: `job-loop.ts` 2,180 lines changed 37 times in 90 days, `tools.ts` 2,088 (30), `repl.ts` 1,640 (22), `acp-server.ts` 1,095 (10), `index.ts` 877 (28). Big _and_ hot means every feature pays a review cost proportional to file size, and concurrent branches conflict in the same regions.

The files are not messy by accident: each class owns a real responsibility (the loop, the tool executor, the REPL). The problem is that each has accumulated several responsibilities, and neither file has a natural seam at the top level: most methods hang off `this` with shared mutable state.

## Decision

Extract one responsibility at a time, behavior-preserving, with the existing test suite as the contract:

1. **One responsibility per PR.** Each slice moves a coherent block into its own module, with the smallest interface that block actually needs (an options object of callbacks/state, not the whole `JobLoop`).
2. **No public API change.** `JobLoop`, `ToolExecutor`, and command signatures stay as they are; extracted modules are internal.
3. **Tests before and after.** The slice must be green on the existing tests unchanged, plus any new unit tests that pin the moved boundary.
4. **Rebase promptly.** These files are hot: a slice that sits behind main invites conflicts. Land slices small and fast.

Planned slices, in order of boundary cleanliness (revised as each lands):

1. **Supervisor bridge** (`JobLoop` → `src/cil/supervisor-bridge.ts`): the orchestrator instance, background-subagent registry, `task_status`, and the message/cancel wiring. Backed by the supervisor/background tests.
2. **Prompt templates** (`EXECUTOR_PROMPT` and friends → `src/cil/prompts.ts`): pure constants, trivially verifiable.
3. **Context assembly**: project context building, compaction, refreshed-context block.
4. **Tool table by domain** (`ToolExecutor`): registrations grouped (file ops, shell, web, agents, session) instead of one big table.

## Alternatives considered

- **Big-bang rewrite of the loop into small classes.** Rejected: the tests are integration-level (whole-loop flows), so a rewrite would need a new test architecture and weeks of risk for the same outcome. Incremental slices keep the suite meaningful at every step.
- **Leave the files as they are.** Rejected: churn data shows the cost is recurring, and every new feature (this session added several) widens the gap.
- **Split purely by file size (cut at N lines).** Rejected: cutting mid-responsibility creates two halves that still share state through exports; boundaries must follow behavior.

## Consequences

Positive: smaller review surface per change, fewer conflicts, each extracted module becomes independently testable.

Costs/risks: a slice can subtly change initialization order or shared-state timing in async orchestration; that is why slices are behavior-preserving with unchanged tests, and why the first (supervisor) slice is the riskiest and gets the most scrutiny.

Rollback: each slice is one PR; reverting it restores the previous file exactly (no data or protocol migration is involved).

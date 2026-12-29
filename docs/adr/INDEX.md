# Architecture Decision Records (ADR) Index

This directory holds the architecture decision records for CodeThon CLI.
Each ADR records a significant design decision: the context, evidence,
decision, alternatives considered, consequences, and rollout.

All ADRs below are **Accepted** unless noted otherwise. An ADR may be
superseded by a later ADR or amendment; the index notes that when it
happens.

## Navigation

| ADR | Date | Topic | Decision |
|-----|------|-------|----------|
| [0001](0001-single-renderer.md) | 2026-12-13 | Rendering / UI | Single scrollback renderer for execution runs |
| [0002](0002-git-shadow-snapshots.md) | 2026-12-17 | Recovery / state | Git-shadow per-iteration snapshots for execute runs |
| [0003](0003-standalone-binary-sea.md) | 2026-12-17 | Distribution | Standalone Node SEA binary as an additional channel |
| [0004](0004-fullscreen-renderer.md) | 2026-12-17 | Rendering / UI | Fullscreen renderer adopted as opt-in (verdict 2026-12-18) |
| [0005](0005-binary-signing-notarization.md) | 2026-12-18 | Distribution | Binary signing + notarization decision (amends 0003 rollout) |
| [0006](0006-agent-orchestration.md) | 2026-12-18 | Architecture | Agent orchestration supervisor |
| [0007](0007-incremental-module-extraction.md) | 2026-12-19 | Code health | Incremental extraction from god files |

## Decisions by topic

### Rendering & UI

**ADR 0001 — Single scrollback renderer for execution runs** (2026-12-13)

Replaced five coexisting rendering surfaces (Ink post-command card, V4
fullscreen workspace, inline fullscreen dashboard, scrollback line mode,
REPL editor) with one stream-injected scrollback presenter consuming
`RuntimeEvent`s. Deleted the Ink card, V4 workspace, and the fullscreen
dashboard; dropped the `ink`/`react`/`react-devtools-core` dependency.
Introduced the `DisplayContext` seam (injected stdin/stdout/columns/rows/
isTTY/env) so presenters are testable without a real terminal. `--tui` is
kept as a documented no-op; `CODETHON_FULLSCREEN=1` is ignored after the
rollout.

**ADR 0004 — Fullscreen renderer adopted as opt-in** (2026-12-17; verdict 2026-12-18)

Measured a ~270-line fullscreen prototype built over the scrollback
presenter's shared seams (`DisplayContext`, `RuntimeEvent` stream, approval
pane, steering queue, display modes, completion receipt). Verdict: adopt
as opt-in only, engaged via `CODETHON_TUI=fullscreen` or an explicit
`--tui` flag; the scrollback presenter remains the default everywhere and
fullscreen never activates in `--print` mode. Deferred surfaces (milestone
panel, inline-diff drawer, resize listener) stay deferred.

### Recovery & state

**ADR 0002 — Git-shadow per-iteration snapshots for execute runs** (2026-12-17)

Adopted (adapted scope from spike #153): a shadow git repo per project
under `CODETHON_HOME` (`GIT_DIR` outside the work tree, dedicated index
file, `core.autocrlf=false`) snapshots the tree once per JobLoop iteration
after tool execution. Unchanged trees are skipped (porcelain/tree-id
pre-check); changed-path attribution is recorded on the checkpoint record.
Files over 2 MiB are excluded pre-add; project `.gitignore` is respected;
snapshot failures warn and continue. Opt-out via layered config
`snapshots: { enabled: false }`. Staged `/undo`/`/redo` operate only on the
last iteration's attributed paths.

### Distribution & release

**ADR 0003 — Standalone binary via Node SEA as an additional channel** (2026-12-17)

Adopted Node SEA standalone binaries as an additional, opt-in distribution
channel; npm remains primary. The shipped npm ESM bundle is unchanged.
A separate fully-bundled CJS entry (tsup `noExternal: all`) is injected
into the official Node binary per platform via postject (~90 MB per
artifact). Signing must land before binaries are release-linked (see ADR
0005). Follow-ups: CI build matrix (#183), signing decision (#184), install
scripts (#185).

**ADR 0005 — Binary signing + notarization decision** (2026-12-18; amends ADR 0003)

Sign both proprietary platforms; skip Linux (per-artifact SHA256SUMS
suffice). Windows: OV certificate via a cloud-HSM CA (e.g. SSL.com +
eSigner, ~$129/yr); EV rejected (no SmartScreen advantage since 2024);
Azure Artifact Signing is the recorded revisit trigger if individual
eligibility expands beyond US/Canada. macOS: Apple Developer Program
($99/yr), Developer ID Application, hardened runtime with
`scripts/sea-entitlements.plist`, notarization via `notarytool` + stapling.
Release-linking gate: binaries attach to a GitHub Release only when
`SEA_SIGNING_ENABLED=true`; until CI signing exists, tags ship the npm
tarball only.

### Architecture & orchestration

**ADR 0006 — Agent orchestration supervisor** (2026-12-18)

Added an in-process `AgentOrchestrator` (`src/cil/agent-orchestrator.ts`)
owned by the `JobLoop`, surfaced through the existing `task` tool:
`task {name, dependsOn}` registers a named agent and returns
`{orchestrated: true, name, status}` immediately without blocking the
parent. Scheduling starts an agent once every dependency is settled;
dependency status/summary is appended to the dependent's prompt. Concurrency
is capped (default 2). Duplicate/empty names, self-dependencies, and cycles
are structured errors. Later slices add `agent_message` + `blackboard_*`
tools and HTTP/SDK endpoints.

### Code health

**ADR 0007 — Incremental extraction from god files** (2026-12-19)

Extract one responsibility at a time from hot, large files
(`job-loop.ts`, `tools.ts`, `repl.ts`, `acp-server.ts`, `index.ts`),
behavior-preserving, with the existing test suite as the contract. Rules:
one responsibility per PR; no public API change; tests before and after;
rebase promptly because the files are hot. Landed slices: background-subagent
registry (#251), prompt templates (#252), tool catalog (#254). Context
assembly and tool-table regrouping are deferred or partial.

## How to use this directory

- Read an ADR for the context, evidence, and rationale behind a decision,
  not just the outcome.
- If a new decision changes or reverses an accepted ADR, write a new ADR
  that supersedes the old one and update this index.
- Spike scripts committed with ADRs (e.g.
  `scripts/snapshot-spike-benchmark.mjs`, `scripts/binary-spike-sea.mjs`)
  reproduce the evidence in each record.

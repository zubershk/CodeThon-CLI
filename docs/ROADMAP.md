# CodeThon CLI Roadmap

Derived from the [2026-12-12 audit](audit/2026-12-12-findings.md). Work is
**issue-first**: every change starts as a GitHub issue and lands as one small,
linked PR. Phases are executed in order; each phase's child issues are filed
when the phase starts (P0 children already exist and are sub-issues of the P0 epic).

## Principles

- One issue → one small PR stating Problem → Solution → Scope → Verification → Risks.
- No direct pushes to `main`; merges only after checks and maintainer review.
- Agent-private guidance (`AGENTS.md`) is local-only and never committed;
  product-facing architecture docs live in this repository.
- Behaviour changes ship with tests; docs change in the same PR as the behaviour.

## Phases

| Phase | Epic | Status | Goal |
|---|---|---|---|
| P0 | [#3](https://github.com/zubershk/CodeThon-CLI/issues/3) | Complete | Safety & correctness stop-bleeds: hermetic tests, one policy path, secrets handling, compaction/completion/journal fixes, parseable `--output json` |
| P1 | [#4](https://github.com/zubershk/CodeThon-CLI/issues/4) | Complete | Canonical agent runtime: provider-native tool-calling, content-part model, typed streaming/abort/retry, tool registry, single command registry, converged executors |
| P2 | [#5](https://github.com/zubershk/CodeThon-CLI/issues/5) | Complete | Sessions & context: versioned atomic session store, resumable/forked sessions, model-aware `ContextManager`, project-instruction hierarchy, real usage accounting |
| P3 | [#6](https://github.com/zubershk/CodeThon-CLI/issues/6) | Complete | Honest TUI: one renderer ([ADR 0001](adr/0001-single-renderer.md): scrollback presenter), in-TUI approvals, working-or-removed drawers, grapheme-correct layout, persistent history |
| P4 | [#20](https://github.com/zubershk/CodeThon-CLI/issues/20) | Open | Extensibility: MCP client, real subagents (`task` tool), single model registry, custom provider endpoints |
| P5 | [#7](https://github.com/zubershk/CodeThon-CLI/issues/7) | Open | Quality gates: CI matrix, lint/format, npm workspaces + single lockfile, version single-sourcing, behavioural e2e, path-filtered Vercel previews ([#27](https://github.com/zubershk/CodeThon-CLI/issues/27)) |

## Inspiration

Proven patterns from [OpenCode](https://github.com/anomalyco/opencode) are adopted
selectively per phase — see the decision log in
[`docs/inspiration-opencode.md`](inspiration-opencode.md), tracked by epic
[#86](https://github.com/zubershk/CodeThon-CLI/issues/86).

## Target architecture (P1–P2 end state)

```text
Hosts:    REPL/TUI · CLI (stderr=human, stdout=result) · headless/SDK
Runtime:  one session loop — evidence-based termination, stall detection,
          budgets (iterations/time/tokens/cost), working resume
Provider: canonical content parts, native tool-calling, typed stream
          (deltas, stop reason, usage), AbortSignal, typed errors + retry
Tools:    registry {schema, execute(ctx), policy, parallel-safe}
          behind one policy engine; structured argv, never shell:true
Context:  model-aware budgets, preflight compaction, instruction hierarchy,
          prompt-cache breakpoints
Store:    one versioned append-only session store; atomic, locked, quarantined
```

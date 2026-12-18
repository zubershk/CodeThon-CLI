# ADR 0006: Agent orchestration supervisor

- Status: Accepted (incremental; slice 1 landed with #219, slices 2–3 tracked in epic #218)
- Date: 2026-12-18
- Tracking: epic #218; slices #219 (supervisor core), #220 (messaging + blackboard), #221 (server API + SDK)

## Context

CodeThon has orchestration primitives: subagents with their own sessions/budgets, background subagents with poll/cancel, worktree isolation, steering injection, plan-mode read-only agents, and an HTTP/SSE server. What it lacks is a supervisor: dependency ordering between agents, agent-to-agent messaging, a shared blackboard, and a fleet view. Without one, multi-agent work means the parent prompting children one by one and parsing prose.

## Decision

Add an in-process `AgentOrchestrator` (`src/cil/agent-orchestrator.ts`) owned by the `JobLoop`, surfaced through the existing `task` tool:

- `task {name, dependsOn}` registers a named agent and returns `{orchestrated: true, name, status}` immediately (never blocks the parent).
- Scheduling: an agent starts once every dependency is settled (completed/failed/cancelled); dependency status + summary are appended to the dependent's prompt (`<DEPENDENCIES>`). A failed dependency does not block dependents by default (their status is visible to the dependent).
- Concurrency is capped (default 2), configurable on the orchestrator.
- Validation: duplicate names, empty names, self-dependencies, and cycles (forward references are allowed, so cycles are reachable) are structured errors.
- `task_status` listings include supervisor agents; completions surface as subagent lifecycle events.
- Later slices: `agent_message` + `blackboard_*` tools (#220), and HTTP/SDK endpoints (#221).

## Alternatives considered

- **Server-first supervisor.** Rejected for slice 1: the CLI must be useful without a running server; the orchestrator is transport-agnostic and the server wraps it later.
- **Dependency edges in the task tool only (no orchestrator).** Rejected: state, concurrency, validation and status need one owner; scattered maps in ToolExecutor would duplicate the registry.
- **Block dependents on a failed dependency.** Rejected as the default: agents can decide from the recorded status; blocking hides information. Revisit if failures cause runaway chains.

## Consequences

Positive: parallel, dependency-ordered fleets inside one run; the parent keeps working; results are structured (JSON) rather than prose; the same object backs the server API later.

Costs/risks: more concurrent child loops share one process (memory, mock-FIFO ordering in tests); a dependent starts even when its dependency failed (documented behavior); the orchestrator is per-loop, so cross-run fleets need the server slice.

Rollback: the feature is inert unless the model calls `task` with `name`; removing the tool parameters restores prior behavior.

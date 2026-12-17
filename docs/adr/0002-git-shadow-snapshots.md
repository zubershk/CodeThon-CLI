# ADR 0002: Git-shadow per-iteration snapshots for execute runs

- Status: Accepted (adopt, adapted scope — spike #153)
- Date: 2026-12-17
- Baseline: `main` @ `fd09324`, Windows 10 (AMD64), Node 22.24.0, Git 2.56.1.windows.2. Benchmark script: `scripts/snapshot-spike-benchmark.mjs` (committed with this ADR; reproduce with `node scripts/snapshot-spike-benchmark.mjs`).
- Tracking: epic #159 (gap 3); spike #153 → implementation slice #162.

## Context

Transcript resume exists, but there is no file-level undo: a bad model edit can only be reverted manually or via git. The reference design (per-model-step before/after snapshots in an internal git object DB, per-message changed-path attribution, staged undo/redo touching only attributed paths) was deferred behind checkpoint convergence (#78 landed on session-store events, so the store now has a place to record attribution).

What exists today, verified by inspection:

- **Manual recovery points** (`/checkpoint save|restore`, `features/recovery.ts`): user-invoked whole-project captures. Real, but not automatic, not per-iteration, and not attributed to agent steps.
- **In-memory `fileHistory`** (`cil/tools.ts`): the executor backs up each written file's prior content for the run's lifetime. Lost on process exit, not persisted, not per-iteration, and `undoLastWrite` restores everything or nothing.
- **Checkpoint conversation snapshots** (#78): resumable transcripts, but they snapshot the *conversation*, not the *working tree*.

## Evidence

Benchmark (script above): copied `apps/cli/src` (168 files) + `.gitignore` + a 200KB payload into a temp project; shadow repo via `GIT_DIR` (outside the work tree) + dedicated `GIT_INDEX_FILE` + `GIT_WORK_TREE`. Twelve simulated agent steps (edits, creates, a delete, a 3MiB random untracked blob, no-op steps), snapshot = `git add` + `git write-tree` + `git commit-tree` per step, attribution checked with `git diff-tree --name-only` between consecutive trees.

Final run (2026-12-17, this machine; earlier same-day runs ranged ±30%):

| Variant | Step median (steps 1–11) | Initial snapshot | No-op steps | Shadow object store |
|---|---|---|---|---|
| Uncapped | ~427ms (range 206–595ms) | 2917ms | identical tree ✓ | 3,606,589 bytes |
| Capped (2MiB/file, excluded pre-add) | ~479ms (range 307–654ms) | 1565ms | identical tree ✓ | 459,568 bytes |

Attribution was exact on every step in both variants (changed paths = files the step actually touched, including the blob create/delete). The earlier spike notes (~160–230ms/step, ~458KiB after 12 steps) are the same order of magnitude; this Windows box with process-spawn overhead is slower per step. Two design facts fell out of the spike drafts:

1. **Evict-after-add does not cap cost.** `git add -A` then `rm --cached` still hashes an oversize blob into the object store (draft 2: capped store 3.6MB, same as uncapped). The cap must exclude oversize files *before* adding (single batched `git add -A -- <keep…>`; draft 3: 460KB).
2. **No-op steps are not free.** `git add` rescans the tree (~300ms here) even when nothing changed; the tree id proves unchanged after the fact, but skipping the add needs a cheap pre-check (`git status --porcelain` in the shadow env, or the iteration's touched-paths from tool evidence) — still one git spawn.

Cost framing: ~0.35–0.5s per iteration against multi-second model generations is acceptable overhead for execute runs, and it is opt-out-able. It would not be acceptable as a per-tool-call tax, hence the cadence decision below.

## Decision

**Adopt, adapted: git-shadow snapshots at JobLoop iteration boundaries for execute runs only.** No production wiring in this spike; implementation is slice #162 with scope pinned here:

- Shadow repo per project under `CODETHON_HOME` (keyed like the session store's canonical project identity), `GIT_DIR` outside the work tree, dedicated index file, `core.autocrlf=false` (benchmark bit us with CRLF warnings; snapshots must be byte-stable).
- Cadence: once per JobLoop iteration (not per tool call), after tool execution. Skip when the tree is unchanged (porcelain/tree-id check); record changed-path attribution (diff vs previous snapshot tree) on the checkpoint record for that iteration.
- Caps: files over 2MiB excluded pre-add (tracked oversize files evicted from the shadow tree once); project `.gitignore` respected by git itself; snapshot failures warn-and-continue and never block the run's writes.
- Retention: snapshot refs kept per session; refs older than the retention window (default 7 days, layered config) pruned on new snapshots; object growth is otherwise bounded by changed content (git dedupes) and the per-file cap. A `gc` pass is deferred until store size warrants it operationally.
- Undo/redo semantics (#162): `/undo` stages a rollback of the last iteration's *attributed paths only* (restoring deletions, removing creations, reverting edits from the previous tree) and rewinds the checkpoint conversation; `/redo` cancels the staging. Editor protocol surfaces the same two commands.
- Opt-out: layered config `snapshots: { enabled: false }` (checked in #162 acceptance).

## Alternatives considered

- **Copy-based snapshots (whole-tree copy per iteration).** Rejected: no dedupe (200KB payload × iterations), no cheap attribution diff, slower on Windows.
- **In-memory `fileHistory` persistence only.** Rejected as the whole answer: it already exists, but it is per-process, un-attributed per iteration, and cannot stage a selective rollback after restart. (It remains useful as the executor-level fast path.)
- **Rely on the user's own git.** Rejected: dirty/uncommitted worktrees are the norm in agent runs; attribution against HEAD misattributes pre-existing changes, and undo would fight the user's repo state. The shadow repo isolates snapshot storage from the user's `.git` entirely.
- **Reject snapshots outright.** Rejected on evidence: attribution is exact, store stays sub-MB for this repo's shape under the cap, and per-iteration cost is small next to model latency. The honest costs are spawn overhead on no-op steps and one-time initial-add cost per project shadow (amortized across sessions).

## Consequences

Positive: file-level undo/redo with correct attribution becomes possible on top of checkpoint convergence; storage cost is bounded and deduped by git; failures degrade to today's behavior (warn-and-continue).

Negative / costs (accepted): ~0.35–0.5s per active iteration on Windows (less on POSIX, less with the porcelain pre-check); a persistent shadow store per project under `CODETHON_HOME`; snapshot semantics only cover JobLoop execute runs (plain REPL Q&A and one-shot commands outside `/execute`/ACP execute paths do not snapshot — documented in #162).

Rollback criteria: if #162's implementation shows per-iteration overhead dominating on realistic runs (e.g. >20% wall-clock on the required CI matrix benchmarks), revisit by superseding this ADR — do not silently widen/narrow the cadence.

## Rollout

ADR (#153, this file) → implementation slice #162 (shadow snapshots per iteration, attribution on checkpoint records, staged `/undo`+`/redo`, editor-protocol surfacing, `snapshots.enabled` opt-out) with benchmarks re-run against these numbers in its PR body.

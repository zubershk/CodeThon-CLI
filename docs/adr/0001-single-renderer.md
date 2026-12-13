# ADR 0001: Single scrollback renderer for execution runs

- Status: Accepted
- Date: 2026-12-13
- Baseline: `main` @ `952affc` (post-P2). All measurements below were taken on that tree; line references are to it.
- Tracking: Epic P3 #6; slices #93 (this ADR) → #109.

## Context

Five rendering surfaces coexist, entered through inconsistent gates:

| Surface | Entry point | Notes (verified) |
|---|---|---|
| Ink post-command card | `src/index.ts` `runHandler` → `renderCommandWorkspaceSummary` | Exits after **20 ms** (`src/tui/ink-command-workspace.ts:53`). Gating (`shouldRenderCommandWorkspace`, lines 23–34) checks only stdout-TTY, `TERM=dumb`, output mode, and command name — no stdin-TTY, CI, or size check. Sole `ink`/`react` importer in `src/` (lines 1–2). |
| V4 fullscreen workspace | `execute.ts` `executeV4WorkspaceMode` (dispatch `execute.ts:1233`) | Custom cell buffer (`src/ui/terminal-renderer.ts`, 311 lines) + `src/tui/v4-workspace.ts` (574) + `src/tui/v4-state.ts` (522). Enabled only at ≥88×24, TTY, not CI/dumb/`CODETHON_TUI=0` (`v4-workspace.ts` `enabled` getter). |
| Third fullscreen dashboard | Inline in `executeCommand` (`execute.ts`, gated by `shouldUseFullscreenRenderer` at line 945) | `CODETHON_FULLSCREEN=1` bypasses every gate at line 946 and force-selects this renderer (and force-disables V4 at line 953). |
| Scrollback line mode | `executeLineMode` (`execute.ts:960`), `runtime.bus.subscribe(... printRuntimeEvent ...)` (line 1023) | One-line-per-event rendering via `renderRuntimeEventLine` (supernova). Already the de-facto fallback for non-TTY, CI, dumb, and small terminals. |
| REPL editor + `utils/prompt.ts` selects | `src/commands/repl.ts` (1294 lines), `src/utils/prompt.ts` | Interactive surface, not a run renderer. Shares the text-width problems (P3-04) but is not deleted by this decision. |

Measured baseline (reproduce: `Get-Item apps/cli/dist/index.js`, `Select-String apps/cli/package.json '"(ink|react|react-devtools-core)"'`, `(Get-Content <file>).Count`):

- Bundle `dist/index.js`: **473,023 bytes** (minified ESM, single file).
- Declared deps: `ink ^5.2.1`, `react ^18.3.1`, `react-devtools-core ^4.28.5`. The only `react`/`ink` importer is the 20 ms card above; that file does not import `react-devtools-core`.
- Renderer-adjacent code today: `execute.ts` 1,493 lines (three renderers interleaved), `v4-workspace.ts` 574, `v4-state.ts` 522, `terminal-renderer.ts` 311, `ink-command-workspace.ts` 147, `repl.ts` 1,294.

Problems that force a decision (each verified by inspection, not assumed):

1. **Advertised controls do not exist.** The V4 diff-drawer footer promises `[A] Approve [R] Reject [U] Rollback [C] Copy` (`v4-workspace.ts:452`), but the key handler (`v4-workspace.ts:78–99`) handles only Ctrl+C and `drawerForKey` routing, and `drawerForKey` (lines 376–389) binds escape/return/tab and Ctrl+K/M/T/I/D/A/Y to drawers — there is no plain `a`/`r`/`u`/`c` handling anywhere in the path. The palette drawer is a static list; Enter opens the *mission* drawer (line 379), never runs a command. By contrast the REPL's own suggestion palette is real.
2. **"Live" streaming is already buffered.** `JobLoop` buffers tokens per attempt and flushes only after generation succeeds (comment at `src/cil/job-loop.ts:947`), specifically so retries never replay seen text. A cell-buffer repainting token fragments therefore fakes liveness; completed-line flushing is the honest granularity the pipeline actually has.
3. **Fullscreen surfaces fight the terminal.** Alt-screen + cursor hiding (`v4-workspace.ts:102–104`); the REPL resize handler writes `ESC c` (full reset, destroys scrollback) at two sites (`repl.ts:1181`, `repl.ts:1282`). Scrollback needs no repaint: the emulator owns reflow and history.
4. **Accessibility debt.** `NO_COLOR` handling is absent (grep: zero hits in `src/`). Gates are duplicated and inconsistent across surfaces (Ink vs V4 getters above). Icon-only statuses and fabricated metrics (`v4-state.ts`: tokens = chars/4 at lines 264/372, cost = tokens × $0.25/1M flat at lines 476–477, `tokensIn = files × 220` at line 431, invented token distribution) are presented as real in the fullscreen surfaces.
5. **Testability.** Fullscreen views hard-wire `process.stdin/stdout/columns` (V4 `enabled` getter, REPL render paths, `prompt.ts`), so resize/paste/approval/steering flows cannot be tested without a terminal. The scrollback line path was already the fallback for CI/dumb/small terminals — i.e. the most-tested-by-necessity surface.

## Decision

**One run renderer: a stream-injected scrollback presenter.** All other run surfaces are deleted (slice order in the rollout below):

- P3-01 (#94): delete the Ink card and its `index.ts` wiring; replace with one scrollback summary line; drop `ink`/`react`/`react-devtools-core` after grep-verifying no other importers.
- P3-02 (#95): new presenter consuming `RuntimeEvent`s (reusing `renderRuntimeEventLine` + one receipt renderer), token text flushed per completed line, tool-markup scrubbing consolidated into one tested helper; delete V4 workspace, the fullscreen dashboard, `v4-state.ts`/`v4-workspace.ts`, and the `SHORTCUTS` advertisement.
- P3-03 (#96): delete dead UI modules left behind.
- The REPL editor is **not** a run renderer and is not deleted; it shares the corrected text core (P3-04, #97), the extracted editor core (P3-05, #98), and display-mode resolution (P3-12, #105).

**Seam contract** (consumed by P3-02, P3-08 live approvals, P3-10 steering, P3-13 print mode, P3-15 test harness):

```ts
export interface DisplayContext {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  columns: number;
  rows: number;
  isTTY: boolean;
  env: NodeJS.ProcessEnv;
}
```

Presenters take a `DisplayContext` (production resolves it from `process.*`; tests inject fakes) and write only to `stdout` as injected. Display *mode* resolution (color/motion/screen-reader) layers on this in P3-12; this ADR fixes only the injection seam.

**Flag/env decisions:**

- `--tui`: kept accepted for script compatibility; documented **no-op** once the presenter lands (scrollback is always the surface). `--no-tui`: kept accepted (already the behavior).
- `CODETHON_FULLSCREEN=1`: ignored after P3-02 (no warning spam; documented in the P3-16 sweep).
- `CODETHON_TUI=0`, `CODETHON_COMMAND_WORKSPACE=0`: moot after deletions; documented as ignored in P3-16.

## Alternatives considered

- **Keep V4 (cell-buffer) as the single renderer.** Rejected: it needs width-correct cells (P3-04), resize repaint, and modal approvals inside a raw-mode key handler that today only routes drawers/cancel — plus a separate screen-reader path anyway. That is two renderers again, with the harder one kept.
- **Grow Ink into a persistent app.** Rejected: the only Ink surface is a 20 ms post-hoc card; a persistent Ink app is a ground-up build carrying React/Ink weight for every user, with no test library in-repo, to reach parity with lines the terminal already renders well.
- **Keep all surfaces, fix gates.** Rejected: preserves fake controls and fabricated metrics, keeps three implementations of the same event→screen mapping, and leaves CI/dumb/small-terminal users on the least-loved path — which is the path most actually exercised.

## Consequences

Positive: one event→screen mapping to test (fake-stream injection), no React/Ink in the bundle, honest completed-line streaming, scrollback preserved across resizes, fabricated metrics deleted with their displays, and a single seam for approvals/steering/print/accessibility modes.

Negative / costs (accepted): loss of the spatial dashboard and drawers. Mitigations already in tree: milestone panels render in scrollback (`renderExecuteStart`), and post-run inspection is real (`ct inspect`/`replay`/`diff`/`sessions`). Token-scrub consolidation must keep pinning current text-tool leakage behavior with tests (P3-02).

Rollback criteria: if the presenter cannot meet P3-02's acceptance (coherent output at 40×120, 80×24, `TERM=dumb`; no alt-screen sequences), revisit by superseding ADR — do not resurrect a deleted surface silently.

## Rollout

00 ADR (#93, this file) → 01 Ink deletion (#94) → 02 presenter + V4/dashboard deletion (#95) → 03 dead UI (#96). P3-04 (#97, text core) lands early in parallel; P3-08 (#101), P3-10 (#103), P3-13 (#106) build on the seam; P3-15 (#108) formalizes the harness; P3-16 (#109) closes the epic with the honesty sweep.

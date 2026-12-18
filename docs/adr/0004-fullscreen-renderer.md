# ADR 0004: Fullscreen renderer — adopted as opt-in (#201)

- Status: Accepted (adopt as opt-in, 2026-12-18 — see Verdict below; supersedes the Proposed spike status)
- Date: 2026-12-17
- Baseline: `main` @ `fd09324`, Windows 10 (AMD64), Node 22.24.0. Prototype: `apps/cli/src/tui/fullscreen-prototype.ts` + `__tests__/fullscreen-prototype.test.ts` (committed with this ADR, NOT imported anywhere).
- Tracking: epic #159 (gap 12); spike #171 (child slice of #159).

## Context

ADR 0001 selected a single scrollback renderer and deleted V4/fullscreen/Ink surfaces, citing testability, accessibility, and Windows stability. That decision predated the ApprovalPort (#101), steering arbiter (#103), display modes (#105), fake-terminal harness (#108), and gated PTY smoke infrastructure — facts that change the cost/benefit of an opt-in fullscreen renderer. #171 is the measurement gate.

## Evidence

Prototype (~270 lines incl. docs) builds the fullscreen surface over the scrollback presenter's seams:

- **Seams shared:** `DisplayContext` injection (`DisplayContext` in `scrollback-presenter.ts`), `RuntimeEvent` stream (`renderEvent`), approval pane (`renderApprovalRequest` with structured diff lines via `structuredDiffLines` from #161), steering queue (`renderSteeringQueued/Rejected`), display modes (`resolveDisplayMode`/`theme` color gating), completion receipt (`renderReceipt`).
- **Reuse:** `scrubToolMarkup`, `stageForEvent`, theme palette, `truncateText` — zero new helper surface.
- **Design:** one alt-screen frame per frame, frame buffer → ANSI `ESC[H` repaint, alt-screen entered exactly once per run (receipt start) and exited once at receipt completion, receipt then left in scrollback as plain lines (honoring ADR 0001's scrollback-preservation requirement). `renderStart`/`renderEvent`/`renderReceipt` signatures match the presenter so a swap is mechanically small.

Measurements via fake-terminal harness at 80x24, 40x10 (downsize), 120x40 (upsize), plus a 1000-event stream:

| Scenario | Result |
|---|---|
| size reflow | frame stays within new columns/rows after resize; no truncation past width |
| NO_COLOR capture | zero ESC sequences |
| screen-reader capture | zero ESC sequences, no `│` box drawing, type-named event lines |
| dumb / non-TTY | degraded path (degraded guard in prototype) |
| alt-screen enter/exit per run | exactly one `ESC[?1049h` at start, exactly one `ESC[?1049l` at receipt |
| completion after exit | receipt present in scrollback after alt-screen leaves |
| 1000-event stream | all events processed; first (`event 0`) and last (`event 999`) present in final frame output |

Code size accounting (lines incl. docs): prototype ~270; presenter ~470 for `renderStart/renderEvent/writeToken/writeTokens/flushTokens/renderApprovalRequest/renderSteering/renderReceipt` plus the same helper reuse. The prototype implements ~60% of presenter surfaces (missing: milestones panel, inline diff drawer wiring beyond text lines, live token-per-event vs per-line tuning). Remaining work if adopted: `execute.ts`/`ct acp` wire-in, terminal size-change listener, `textarea`/inline-diff drawer UX, `--tui` docs sweep.

## Decision

**Deferred verdict.** This ADR records the measurements; the adopt/adapt/reject decision is intentionally NOT made here. Three live options:

1. **Reject** — scrollback remains the sole renderer; prototype deleted. Rationale consistent with ADR 0001; the evidence above supports it.
2. **Adapt** — pull selected elements (inline diff blocks, milestone panels as scrollback panels) into the scrollback presenter without a fullscreen surface.
3. **Adopt as opt-in** — gate behind `CODETHON_TUI=fullscreen` exactly as prototyped (`isFullscreenPrototypeEnabled`), keep presenter as default, add the missing surfaces above.

Whoever decides must write the verdict into this ADR (supersede the "Proposed" status) before any production import of `fullscreen-prototype.ts`.

## Alternatives considered

- **Reject** (above).
- **Keep everything, fix gates (the pre-ADR-0001 state).** Rejected again: preserves fake controls and three implementations of the same event→screen mapping.
- **Grow Ink into a persistent app.** Rejected as in ADR 0001: Ink carries React weight for every user, no test library in-repo, to reach parity with lines the terminal already renders well.

## Consequences

Positive (if rejected): no new code to maintain, ADR 0001 stands with fresh evidence, fake-terminal/PTY smoke infra remains for presenter work. Positive (if adapted/adopted): opt-in spatial UX for users who want it, measured on shared seams.

Negative / costs accepted by the evidence: ~270 more lines if adopted; alt-screen race conditions on Windows Terminal vs ConPTY; resize→draw window; fullscreen output is not terminal-scrollback-searchable until receipt exit (mitigated by exit-once design).

Rollback criteria: if the verdict is "reject", delete `fullscreen-prototype.ts` + its test + this ADR's contents and record the rejection here.

## Rollout

ADR #171 (this file) → verdict (adopt/adapt/reject as a superseding entry or amendment) → follow-up slice if adopted (wire-in + missing surfaces). Until the verdict lands, `fullscreen-prototype.ts` stays uncommitted-to-production (it is committed to git only as spike evidence, and nothing imports it).

## Verdict — adopted as opt-in (2026-12-18, #201)

**Option 3 (adopt as opt-in) is accepted.** Reasoning: the prototype
proved the shared seams (DisplayContext, RuntimeEvent,
ApprovalPort, display modes) carry a fullscreen surface at ~270
lines with the ADR 0001 guarantees intact (receipt survives in
scrollback, screen-reader/plain degraded paths emit zero ESC/box
drawing, alt-screen entered/exited exactly once per run). The
scrollback presenter remains the default everywhere; fullscreen
engages only via `CODETHON_TUI=fullscreen` or an explicit `--tui`
flag, and never in `--print` mode (stdout contract). Known deferred
surfaces from the spike (milestone panel, inline-diff drawer
wiring, resize listener) stay deferred — the opt-in renderer is
honest about being a spatial view of the same event stream, not a
second product. Rollback: unset the env/flag; no other surface
changes. Implemented in #201 (`shouldUseFullscreenPresenter` gate
in execute.ts; CLI `--tui` now honest: explicit flag only).

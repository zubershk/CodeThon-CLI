# ADR 0003: Standalone binary via Node SEA as an additional channel

- Status: Accepted (adopt as additional opt-in channel; npm remains primary) — spike #170
- Date: 2026-12-17
- Baseline: `main` @ `fd09324`, Windows 10 (AMD64), Node 22.24.0. Prototype script: `scripts/binary-spike-sea.mjs` (committed with this ADR).
- Tracking: epic #159 (gap 11); spike #170 → follow-ups #183 (build matrix), #184 (signing decision), #185 (install script).
- Amended by ADR 0005 (signing/notarization decision, #184): rollout gate `SEA_SIGNING_ENABLED` landed with it; no binary is release-linked until CI signing exists.

## Context

Distribution is npm-tarball-only. The practical cost is the Node prerequisite itself: on a clean Windows machine there is no Node, no npm, and often no Git — `npm install -g codethon-cli` cannot even start. Reference tools ship standalone binaries plus install scripts for exactly this reason. Whether that channel is worth its maintenance cost was unevaluated folklore; this spike measures it.

Two findings from the spike shape everything:

1. **The shipped ESM bundle is not standalone.** `dist/index.js` (505,059 bytes) externalizes all npm deps (they appear as top-level `import` statements resolved from `node_modules` at runtime). Any single-file executable needs a fully-bundled entry (`noExternal: all`).
2. **Node SEA on Node 22 only loads CommonJS entries.** Feeding the ESM bundle (or a `.mjs` copy) fails at runtime with "Failed to load the ES module … set type: module" — SEA treats the blob entry as CJS regardless of extension. The working path is a fully-bundled **CJS** entry (2,952,720 bytes via tsup `noExternal: [/.*/]`), verified standalone by running it from a bare temp dir before injection.

## Evidence

Prototype (script above; injection into a copy of the official `node.exe` via postject):

| Artifact | Size |
|---|---|
| ESM dist (externalized deps) | 505,059 bytes |
| Fully-bundled CJS entry | 2,952,720 bytes |
| Official `node.exe` (v22.24.0 win-x64) | 87,428,936 bytes |
| **SEA executable** | **90,508,288 bytes (~86 MiB)** |

Cold-start medians (5 runs each, this Windows box; first-run antivirus scanning of a newly-written 90MB exe shows as outliers, so medians matter):

| Command | `node dist/index.js` | SEA binary |
|---|---|---|
| `--version` | 1560ms (1034–3177) | 561ms (474–3667) |
| `help` | 1452ms (1383–3876) | 425ms (382–3153) |

Smoke: `ct-sea --version` → `1.2.0`; `ct-sea help` renders the full command guide; `ct-sea doctor` produces the identical health report to the npm build (10 pass / 1 expected failure for the unset API key in the smoke home).

Platform assessment (only Windows prototyped locally, per the time-box): SEA injection is per-platform — each OS/arch needs its own official Node binary + postject run on that platform (postject handles PE/Mach-O/ELF but cross-injection is not the supported path). CI matrix on `windows-latest`/`ubuntu-latest`/`macos-latest` is therefore the realistic build shape: ~90MB per artifact, a few extra release minutes. Linux note: official Node binaries assume a modern glibc baseline; very old distros are out of scope for the binary channel (npm channel remains). No AVX2/baseline variant problem: the official win-x64 Node binary is the baseline build.

Signing (the real cost center, spiked as follow-up #184): postject warns "The signature seems corrupted!" — any injection invalidates the Authenticode signature, so shipped binaries start with zero reputation. Windows needs an OV/EV certificate decision (SmartScreen friction until reputation builds); macOS needs Developer ID signing + notarization ($99/yr program, hardened-runtime entitlements for Node). Linux needs none. Updates are full-binary replacements (~90MB per release) vs npm's incremental tarballs — acceptable for an opt-in channel, wasteful as the only channel.

`@yao-pkg/pkg` (pkg-class) was assessed but not prototyped: it would need the same fully-bundled CJS entry, wraps the same Node binary in a snapshot FS, and adds an unmaintained-upstream fork dependency. Nothing in its model beats SEA for this codebase (pure-JS deps, no native modules, single-file bundle already achieved); SEA is an official Node mechanism with no extra runtime dependency.

## Decision

**Adopt Node SEA standalone binaries as an additional, opt-in distribution channel; npm remains primary.** No release-channel changes in the spike. Follow-ups filed:

- #183 — CI build matrix (win/mac/linux SEA builds from the same commit, SHA256SUMS, release assets, per-OS smoke).
- #184 — signing/notarization decision spike (certificate costs, macOS notarization entitlements) recorded as an ADR amendment before binaries are release-linked.
- #185 — install scripts (PowerShell/POSIX: detect OS/arch, verify checksum, put `ct` on PATH) + README channel docs.

The binary build uses a **separate fully-bundled CJS entry** produced at release-build time (tsup `noExternal: all`); the shipped npm ESM bundle and its packaging are unchanged.

## Alternatives considered

- **Status quo (npm only).** Rejected: the Node prerequisite is the single largest install-friction item (observed directly on the spike machine), and the measured cost of the binary channel is mostly signing legwork, not engineering.
- **`@yao-pkg/pkg`.** Rejected for now: same CJS bundling prerequisite, extra fork dependency, snapshot-FS quirks; revisit only if SEA's Node-version coupling becomes a problem.
- **Native rewrite / Tauri/Electron wrappers.** Rejected: disproportionate for a terminal CLI that is already a single-file JS bundle.
- **Replace npm with binaries.** Rejected: 90MB full replacements per release, signing costs, and npm users already have a working channel. Additional, not replacement.

## Consequences

Positive: zero-prerequisite install path (`ct.exe`/`ct` + Git only for repo-aware features); startup is measurably faster than `node dist` (no module resolution); same codebase, same config/session stores — channels are interchangeable day to day.

Negative / costs (accepted): ~90MB per platform artifact and per update; release pipeline gains a build matrix + checksum step; unsigned binaries carry SmartScreen/Gatekeeper friction until #184 lands a signing decision; the CJS release entry is a second build artifact to keep honest (the #183 smoke matrix guards it).

Rollback criteria: if the #183 matrix shows per-platform build/signing overhead dominating release effort, or CJS-bundle drift bugs appear that the ESM bundle doesn't have, revisit by superseding this ADR.

## Rollout

ADR (#170, this file) → #183 build matrix + release assets → #184 signing decision (ADR amendment) → #185 install scripts + docs. No binary is release-linked until #184 lands.

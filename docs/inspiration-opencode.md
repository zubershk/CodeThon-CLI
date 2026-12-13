# Inspiration: OpenCode patterns for CodeThon

How CodeThon should selectively adopt proven patterns from
[OpenCode](https://github.com/anomalyco/opencode) (docs: <https://opencode.ai/docs>),
mapped onto the existing roadmap (P2 sessions/context, P3 honest TUI, P4 extensibility,
P5 quality gates). Each adoption lands as its own issue → small PR through the normal
pipeline; this file is the decision log, not a big-bang port.

Status key: **adopt** = take the pattern, **adapt** = take with CodeThon constraints,
**reject** = deliberate non-goal.

Status refresh (P4 start, main `45b6276`): P2 and P3 are complete. Landed from
this log: fork-at-message (#77), prompt-cache breakpoints (#79), the
`ApprovalPort` seam with first-class approval events (#101), live steering
(#103), scrollback presenter + display modes (#95/#105), transcript export
(#107), and user-config `baseURL` with registry fallback (#121, P4-01).
Still open: permission rules/saved approvals (#124, P4-04), `task`-tool
subagents (#123, P4-03), MCP client (#122, P4-02), snapshot spike, markdown
agents/commands/skills, layered config (P5). Sections below mark each item.

## Instructions / rules (`AGENTS.md`) — adopt, refining #76

OpenCode loads a global `AGENTS.md`, then every `AGENTS.md` walking from the
current directory up to the project root; per directory, `AGENTS.md` wins over
`CLAUDE.md` (fallback only, symlink between them deduped). Nested files are
discovered as the agent explores (nearest-first, deduped while the entry lives
in history, reloaded after compaction/revert removes it). Edits to a loaded
file are detected and injected as an instruction update before the next prompt.

- #76 (landed): root `AGENTS.md` + `CLAUDE.md`, delimited DATA block, caps,
  redaction, symlink-escape guard, same-target dedupe.
- Follow-ups: upward discovery (cwd → root, plus a global file), nested
  discovery on read with history-aware dedupe, live-update injection,
  `instructions: [...]` config entries (files/globs/URLs after AGENTS.md).

## Sessions, resume, fork, undo — adopt/adapt (#77, #78)

- **Fork-at-message**: forking creates a new session branched at a chosen
  message, not only at the tail. **Landed in #77** (`--fork <id>[@seq]`).
- **Hidden maintenance agents** (`title`/`summary`/`compaction`, tool-denied,
  unselectable): adopt for auto-generated session titles in listings (#77)
  and as the compaction summarizer identity (#75 follow-ups).
- **Snapshots**: per-model-step before/after filesystem snapshots in an
  internal git object DB; each assistant message records attributed changed
  paths; `/undo` stages a rollback (conversation + files, prompt restored to
  composer), `/redo` cancels; restore touches only attributed paths.
  → #78 converged checkpoints onto session-store events first (landed);
  the snapshot spike (git shadow repo under `CODETHON_HOME`, active-dir
  scope, ≤2 MiB untracked, ignored excluded) remains the open undo/redo
  decision if file-level revert is ever prioritized over transcript resume.
- **Session-scoped model selection** (selection applies to the session, never
  rewrites config) — align CLI/REPL model switching UX.

## Models / providers — adapt (P4, #79 cache decision)

- Catalog-driven selection (`provider/model#variant`) from models.dev +
  provider integrations + user config; `--model` one-shot runs; variants for
  reasoning effort; per-provider/model request overlays (settings/headers/body).
- Local discovery: Ollama / LM Studio / vLLM inventory refresh with reported
  capability/limit metadata.
- **Prompt caching**: automatic Anthropic-style breakpoints (last tool def,
  system prompt, latest message) with per-model `cache.ttl` — this resolves
  the #79 prompt-cache decision toward *implement* (via AI SDK provider
  options), with `cacheFormat` escape hatches for proxies.
  **Implemented in #79**: call-level `providerOptions.anthropic.cacheControl:
  {type:'ephemeral'}` on generate/stream/generateObject (evidence:
  `@ai-sdk/anthropic@4.0.120` `AnthropicLanguageModelOptions.cacheControl`,
  `ai@7.1.5`), scoped to the first-party Anthropic provider, opt-out via
  `CODETHON_PROMPT_CACHE=0`. Anthropic-format proxies remain a follow-up.
- Not adopting: models.dev as a hard runtime dependency (our curated
  registry stays source of truth; a models.dev *sync* can be evaluated later),
  and the long tail of per-endpoint compatibility quirks beyond what our
  providers actually need.

## Permissions / approvals — adopt (#79, P3-08; rules in P4-04)

The `ApprovalPort` seam + first-class `APPROVAL_*` events landed in #101;
the rule layer below is P4-04 (#124).

- Ordered `{action, resource, effect: allow|ask|deny}` rules, last match
  wins, whole-value wildcards; multi-resource checks (any deny > any ask).
- `ask` outcomes: allow once / allow always (durable project-scoped saved
  patterns, never overriding a configured deny) / reject-all-pending.
- Separate hard-deny **policies** layer above rules (org/managed overrides).
- CodeThon advantage to keep: structured argv execution (never `shell:true`)
  makes command resources exact, where OpenCode needs a best-effort shell
  scanner. Adopt the rule shape and saved-approval semantics; skip the scanner.

## Agents & subagents — adopt (P4)

- **Markdown agents**: `.opencode/agents/*.md` (global + project), frontmatter
  `description`/`mode`/`model`/`permissions`/`steps`/`hidden`/`color`, body =
  system prompt; nested paths become agent IDs; JSONC `agents` entries merge.
- Built-ins: `build` (primary, full) / `plan` (primary, read-only) /
  `general` + `explore` subagents; override-by-ID.
- **Subagents**: fresh-context child sessions, background execution with
  parent reports, launch gated by the parent's `subagent` permissions,
  `subagent_depth` limit (default 1).
- Our analog: `.codethon/agents/*.md` discovered from cwd→root + global dir,
  personas from P1 stay as built-ins, `task` tool spawns child sessions on
  the #71 store (**P4-03, #123** — `task` tool first, markdown agent presets
  as the follow-up layer on top). This also sidesteps the P4 no-JS-plugins
  safety constraint.

## Commands & skills — adapt (P3/P4)

- **Markdown slash commands** (`.opencode/commands/*.md`): frontmatter
  `description`/`agent`/`model`/`subagent`, `$ARGUMENTS`/`$1..$n` positional
  expansion, `` !`shell` `` output injection, background-subagent execution,
  hot reload. Adopt into our single command registry (#59): `.codethon/commands/*.md`
  user commands with the same expansion model — but shell blocks must go
  through our policy engine (OpenCode itself warns they run outside its
  permission flow; we can do better).
- **Skills** (`.opencode/skills/*/SKILL.md` discovery): candidate P4 slice
  alongside agents/commands — same file-based, hot-reloadable shape.

## Config — adopt later (P5)

- Layered `opencode.jsonc` (system → global → direct files far→near →
  `.opencode/` dirs), `$schema`, `{env:}`/`{file:}` substitution, merge
  (later scalars win, arrays/rules append).
- `compaction: {auto, keep.tokens, buffer%}` — candidate ContextManager
  refinement (buffer-% headroom instead of fixed reserve).
- `tool_output` line/byte caps as config (ours are scattered constants),
  formatter-after-edit on write tools, watcher ignores, snapshots toggle.

## Editors / ACP — adapt later (post-P4 candidate)

OpenCode runs as an [Agent Client Protocol](https://agentclientprotocol.com)
agent (`opencode acp`): NDJSON JSON-RPC over stdio, stdout carrying protocol
messages only, logs on stderr (`--print-logs`), sessions owned by the client
directory, permission requests with once/always/reject options and diff
previews.

- CodeThon analog: `ct acp` over the session store — `session/new|load|resume|fork`
  map onto #71/#77 primitives, approvals map onto `ApprovalPort` (#101/#124),
  usage/compaction report like #107/#75 already record them. Our `--print`
  stream discipline (#106: stdout clean, human output stderr) is the same
  contract ACP needs, so the presenter work de-risks this.
- Defer until P4 lands (MCP client #122 shares the JSON-RPC plumbing);
  candidate first post-P4 slice, behind the store's stability.

## Language feedback: formatters + diagnostics — adopt (candidate slices)

- **Format-on-edit**: OpenCode formats files after write/edit/patch via
  argv-array formatter definitions (`$FILE` substitution, first-success-wins
  across matches, disabled by default). Adopted shape for us: config-defined
  formatters run through the structured-argv policy engine (never shell),
  only when the executable exists. Small, self-contained slice; pairs with
  the write tools.
- **Diagnostics feedback**: language-server diagnostics after edits are
  OpenCode's runtime investment; our cheaper analog already exists
  (ledger verification checks + build/autofix loops). A full LSP client is
  **defer** — revisit only if a `diagnostics` tool wrapping project-native
  checks (tsc/eslint/ruff) proves insufficient. Do not build a protocol
  engine speculatively.

## Distribution, security posture, quality gates — adapt (P5 mapping)

- **Install channels**: OpenCode ships native binaries + install script +
  package managers. **Reject for now**: npm tarball + GitHub Releases is our
  channel (single-binary packaging would bypass the npm-workspace build we
  just stabilized); revisit only if consumer install friction shows up in
  issues. (This also keeps the still-unconfigured npm-publish secret the
  only release blocker — no new machinery.)
- **Security disclosure**: adopt — a root `SECURITY.md` with private
  reporting guidance (landed with this refresh; previously absent).
- **Lint/format/secret-scan gates**: adopt into P5 as CI checks (oxlint /
  prettier-class tooling equivalents, gitleaks-style secret scanning);
  reject pre-commit-hook enforcement — required CI is the gate we already run.

## Themes & keybinds — reject/defer

- **Themes**: reject. P3 removed the fake theme toggle; the fixed OLED
  palette + `NO_COLOR`/`TERM=dumb` contract (#105) is the accessibility
  story. A theme system would reintroduce untested color surfaces.
- **Custom keybinds**: defer. The REPL editor has three documented chords
  (palette/word-edit/newline) with a recorded conflict decision (#99);
  a keybind config layer earns its complexity only when conflicts multiply.

## Reject / defer deliberately

- **Full-screen TUI rewrite**: P3's scrollback-presenter ADR stands
  (testability/a11y); revisit only with new evidence.
- **Server/HTTP client split & desktop app**: out of scope for a single-binary CLI.
- **JS plugin runtime**: conflicts with P4's no-JS-plugins safety stance;
  markdown agents/commands/skills get the extensibility without it.
- **Shell-scanner-based permissions**: structured argv is strictly better here.

## Sequencing

1. #76 dedupe (done in-slice).
2. #77: fork-at-message (**done**); auto-title hidden-agent pattern (deferred).
3. #78: checkpoint convergence (**done**); snapshot spike (deferred decision).
4. #79: prompt-cache breakpoints (**done**) + permission-rule shape (P4-04, #124).
5. P3: `ApprovalPort` + steering (**done**, #101/#103); approval rules UX and
   markdown user commands carry into P4.
6. P4: user-config `baseURL` (**done**, #121) → MCP client (#122) → `task`
   subagents (#123) → permission rules (#124) → honesty sweep (#125).
   Markdown agents/skills are the follow-up layer on `task`.
7. Post-P4 candidates: `ct acp` editor protocol, format-on-edit, diagnostics
   tool (not full LSP).
8. P5/later: layered `codethon.jsonc`, compaction buffer config, tool_output
   caps as config, lint/format/secret-scan CI gates.

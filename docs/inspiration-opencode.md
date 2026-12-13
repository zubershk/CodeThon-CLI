# Inspiration: OpenCode patterns for CodeThon

How CodeThon should selectively adopt proven patterns from
[OpenCode](https://github.com/anomalyco/opencode) (docs: <https://opencode.ai/docs>),
mapped onto the existing roadmap (P2 sessions/context, P3 honest TUI, P4 extensibility,
P5 quality gates). Each adoption lands as its own issue → small PR through the normal
pipeline; this file is the decision log, not a big-bang port.

Status key: **adopt** = take the pattern, **adapt** = take with CodeThon constraints,
**reject** = deliberate non-goal.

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
  message, not only at the tail. Design #77 `--fork` to support a message
  boundary from the start.
- **Hidden maintenance agents** (`title`/`summary`/`compaction`, tool-denied,
  unselectable): adopt for auto-generated session titles in listings (#77)
  and as the compaction summarizer identity (#75 follow-ups).
- **Snapshots**: per-model-step before/after filesystem snapshots in an
  internal git object DB; each assistant message records attributed changed
  paths; `/undo` stages a rollback (conversation + files, prompt restored to
  composer), `/redo` cancels; restore touches only attributed paths.
  → #78 should spike this (git shadow repo under `CODETHON_HOME`, active-dir
  scope, ≤2 MiB untracked, ignored excluded) *before* converging the three
  dead checkpoint mechanisms onto plain session events.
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

## Permissions / approvals — adopt (#79, P3-08)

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
  the #71 store. This also sidesteps the P4 no-JS-plugins safety constraint.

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

## Reject / defer deliberately

- **Full-screen TUI rewrite**: P3's scrollback-presenter ADR stands
  (testability/a11y); revisit only with new evidence.
- **Server/HTTP client split & desktop app**: out of scope for a single-binary CLI.
- **JS plugin runtime**: conflicts with P4's no-JS-plugins safety stance;
  markdown agents/commands/skills get the extensibility without it.
- **Shell-scanner-based permissions**: structured argv is strictly better here.

## Sequencing

1. #76 dedupe (done in-slice).
2. #77: fork-at-message + auto-title (hidden-agent pattern).
3. #78: snapshot spike (ADR in-PR) before checkpoint convergence.
4. #79: prompt-cache breakpoints (implement, per models doc) + permission-rule
   shape for saved approvals.
5. P3: approval rules UX (once/always/reject), markdown user commands.
6. P4: markdown agents + subagent sessions + skills discovery.
7. P5/later: layered `codethon.jsonc`, compaction buffer config, tool_output caps.

# CodeThon CLI

Provider-agnostic AI coding agent for the terminal. CodeThon helps you configure a model, understand a repo, plan the work, execute concrete tasks, recover from failures, and ship from one CLI.

```bash
npm install -g codethon-cli
ct
```

Current package: `codethon-cli` (latest version: https://www.npmjs.com/package/codethon-cli)

## What It Is

CodeThon CLI is an open-source AI coding agent for the terminal. It is built for developers, hackathon teams, and maintainers who want a local-first workflow instead of a browser-only coding chat.

It can:

- onboard a provider from the terminal
- store provider configuration outside the project repo
- show slash-command suggestions in the REPL
- stream formatted AI output while generation is happening
- analyze codebases and explain what it is checking
- profile code for maintainability and performance risks
- run an autonomous execution loop with guarded tools
- recover context from local project files
- generate launch, README, deployment, and startup material

## Capabilities

Everything below ships today in the terminal CLI:

| Area | Capability |
|---|---|
| **Build** | Autonomous execute loop with verified completion receipts; self-healing builds (`/build`, `/autofix`) |
| **Agents** | Subagents (foreground/background), dependency-ordered supervisor fleets, agent presets, plan mode |
| **Isolation** | Git worktrees for parallel agents; git-shadow snapshots with `/undo` and `/redo` |
| **Tools** | Guarded shell (allowlist + blocked patterns), atomic multi-file patches, structured questions, image reads for vision models, diagnostics, todos |
| **Code Mode** | `execute` runs JavaScript in a sandbox (only `fetch` + `tools`) to compose calls without context bloat |
| **Sessions** | Persistent REPL sessions, resume/continue/fork, export (md/json) |
| **Integrations** | MCP servers, Agent Client Protocol (`ct acp`) for editors, HTTP API + SSE (`ct serve`) with a JS SDK |
| **Extensibility** | Markdown agent presets, slash commands, skills |
| **Providers** | OpenAI, Anthropic, NVIDIA, Groq, DeepSeek, Together, Ollama, LM Studio, any OpenAI-compatible endpoint; `ct model sync` for the external catalog |
| **UX** | Themes, configurable keybinds, opt-in fullscreen (`--tui`), screen-reader/NO_COLOR/reduced-motion degradation |
| **Distribution** | npm (primary); standalone SEA binaries with checksum-verified installers |

## Use Cases

- **Hackathons and prototypes** — `/plan` then `/execute` to go from idea to running scaffold without leaving the terminal.
- **Everyday repo work** — ask in the REPL, or delegate bounded sub-goals to subagents while you keep working.
- **Parallel agent fleets** — supervisor agents with dependencies, each isolated in its own worktree.
- **CI and automation** — drive runs over HTTP (`ct serve`) from scripts, or embed the JS SDK.
- **Editor workflows** — `ct acp` connects the same agent to ACP-capable editors.
- **Recovery-first shipping** — snapshots, undo/redo, and resumable sessions when something goes wrong.

## Terminal UI

CodeThon uses solid terminal icons instead of emoji. The symbols are designed to
stay aligned in PowerShell, Windows Terminal, macOS Terminal, Linux terminals,
and CI logs.

| Icon | Meaning |
|---|---|
| `◆` | Completed successfully |
| `▲` | Warning or user attention needed |
| `■` | Failed or blocked |
| `●` | Active work |
| `▶` | Running or starting an action |

## Install

```bash
npm install -g codethon-cli
ct
```

Requirements:

- Node.js 22 or newer
- Git for repository-aware workflows
- one hosted provider API key or a local model server

### Standalone binary (no Node.js required)

Signed standalone binaries (a single `ct` executable, ~90 MB) are published alongside the npm tarball on GitHub Releases (ADR 0003/0005). The installers detect your OS/architecture, download the binary and its `SHA256SUMS`, verify the checksum, and put `ct` on your PATH:

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/zubershk/CodeThon-CLI/main/scripts/install.ps1 | iex
```

macOS / Linux (POSIX shell):

```bash
curl -fsSL https://raw.githubusercontent.com/zubershk/CodeThon-CLI/main/scripts/install.sh | sh
```

Binaries attach to a release only once CI signing is enabled (`SEA_SIGNING_ENABLED`, ADR 0005); until then the installers say so clearly and the npm channel above is the supported path. Optional version argument: pass `v1.2.0` to install a specific release. Git is still recommended for repository-aware workflows either way.

### Shell completions

```bash
ct completion bash        # or zsh / powershell
```

The script is generated from the installed command registry, so it always
matches your CLI version. Wire it into your profile:

```bash
# bash (~/.bashrc)
eval "$(ct completion bash)"
# zsh (~/.zshrc)
eval "$(ct completion zsh)"
```

```powershell
# PowerShell ($PROFILE)
ct completion powershell | Out-String | Invoke-Expression
```
## First Run

Run `ct`.

If no working provider is configured, CodeThon starts guided setup:

1. Choose a provider.
2. Read provider details and API-key link.
3. Enter the API key if needed.
4. Validate the key.
5. Pick a model.
6. Run a test request.
7. Save configuration and show next actions.

Supported providers:

| Provider | Credential | Notes |
|---|---|---|
| NVIDIA | `NVIDIA_API_KEY` | Free-tier friendly hosted open models |
| OpenAI | `OPENAI_API_KEY` | Strong general coding and tool use |
| Anthropic | `ANTHROPIC_API_KEY` | Long-context reasoning workflows |
| Groq | `GROQ_API_KEY` | Fast hosted inference |
| DeepSeek | `DEEPSEEK_API_KEY` | Reasoning-heavy workflows |
| Together AI | `TOGETHER_API_KEY` | Broad hosted open-model catalog |
| Ollama | none | Local runtime at `localhost:11434` |
| LM Studio / local server | none | OpenAI-compatible local server |

**External model catalog:** `ct model sync` fetches a models.dev-style catalog
(default `https://models.dev/api.json`, override with
`CODETHON_MODEL_CATALOG_URL`) into a versioned cache under `~/.codethon/catalog` with a
24h TTL and ETag revalidation (`--force` bypasses the TTL). The synced catalog merges
*under* the curated registry above — curated capabilities/pricing always win conflicts —
and catalog-only models from supported providers appear in the `ct model` picker, ACP
config options, and capability resolution (annotated `catalog` in listings and `ct doctor`).
Sync is fully optional and offline-tolerant: missing, stale, or corrupt cache changes
nothing about existing configs, and listing/resolution never touch the network. Models
for unsupported providers are skipped during sync.

## Interactive Mode

Running `ct` with no command opens the interactive REPL:

```text
CodeThon >
```

Use `ct` once to open the REPL, then use slash commands inside CodeThon.
Standalone commands such as `ct doctor` still work for scripts, but the primary
builder experience is `/init`, `/plan`, `/execute`, `/analyze`, and `/profile`.

Useful input:

| Input | Result |
|---|---|
| `/` | Open the slash-command palette |
| `/p` | Filter commands such as `/plan` and `/profile` |
| `/help` | Show categorized command help |
| `/status` | Show current project, provider, model, and next actions |
| plain English | Ask the configured AI provider |

Example:

```text
CodeThon > /
  /execute <goal>    Autonomous execution agent
  /explain <file>    Explain a file
  /checkpoint        Recovery points
  /architect         Design architecture
  /summarize         Generate project summary
  /analyze [dir]     Deep codebase analysis
```

## Common Workflow

```text
/auth add
/init
/plan build a Next.js dashboard with Supabase auth
/execute implement the dashboard shell and auth flow
/profile
/doctor
/review
```

## Execute Controls

`/execute <goal>` runs in terminal scrollback by default (opt into the alt-screen fullscreen renderer with `CODETHON_TUI=fullscreen` or `--tui`; ADR 0004): the live
trace, tool activity, and final completion receipt print as ordinary lines you
can scroll back through. While a run is active:

| Input | Action |
|---|---|
| `Ctrl+C` | Gracefully cancel the active run; press again if it is stuck |
| type a line, then `Enter` | Queue steering — applied at the next agent step |
| `y` + `Enter` | Approve a pending `--ask` prompt (anything else rejects) |

In the REPL editor: `Ctrl+K` opens the command palette, `Tab` completes
commands and file paths, `Ctrl+R` searches
history backwards (type to filter, `Ctrl+R` again for older matches, `Enter`
runs, `Esc` restores what you were typing), `Ctrl+D` exits,
`Shift+Enter` inserts a newline, `↑`/`↓` recall persistent command history,
and `Ctrl+W`/`Alt+B`/`Alt+F`/`Alt+D`/`Ctrl+U` edit by word.

#### Configurable REPL keybinds

The chorded editor actions below are remappable via the layered-config
`keybinds` map (see Configuration). Defaults shown are the historical chords;
with no `keybinds` config the editor behaves exactly as before.

| Action | Default chord(s) | Effect |
|---|---|---|
| `palette` | `ctrl+k` | Open the command palette |
| `exit` | `ctrl+d` | Exit the REPL when the editor is empty |
| `newline` | `shift+enter` | Insert a newline |
| `deleteWordBack` | `ctrl+w`, `alt+backspace` | Delete the word before the cursor |
| `wordLeft` | `alt+b` | Move one word left |
| `wordRight` | `alt+f` | Move one word right |
| `deleteWordForward` | `alt+d` | Delete the word after the cursor |
| `killToStart` | `ctrl+u` | Delete everything before the cursor |
| `home` | `ctrl+a` | Move to the start (the `Home` key always works too) |
| `end` | `ctrl+e` | Move to the end (the `End` key always works too) |

```jsonc
// codethon.jsonc — example: move the palette off ctrl+k
{ "keybinds": { "palette": "ctrl+g", "deleteWordBack": ["ctrl+w", "alt+backspace"] } }
```

Rules: every chord needs a modifier (`ctrl`/`alt`/`shift`; `control`/`meta`/
`option` and `enter`/`return` spellings also parse); unmodified keys keep
their always-on behavior and cannot be bound. Unknown actions, malformed
chords, and empties warn and fall back to that action's defaults. On
conflicts the actions above win in table order: an earlier action keeps the
chord, a later user-bound action falls back to its defaults, and if those
still collide it loses just that chord (warned). `Ctrl+C` (cancel) and
`Ctrl+L` (clear) are fixed and not bindable.

## Core Commands

### Setup

| Command | Purpose |
|---|---|
| `/onboard` | Run guided first-run setup again |
| `/auth add` | Add and validate a provider credential |
| `/auth list` | Show configured providers and active model |
| `/auth test [provider]` | Test provider authentication |
| `/auth switch` | Switch provider and model |
| `/auth remove [provider]` | Remove a provider credential |
| `/auth logout` | Remove credentials and reset auth state |
| `/model` | Browse and switch models |
| `/doctor` | Diagnose Node, Git, config, auth, network, and project health |

### Plan And Understand

| Command | Purpose |
|---|---|
| `/init` | Create or register a project workspace |
| `/plan [goal]` | Stream roadmap and architecture generation |
| `/roadmap` | Generate phases and milestones |
| `/architect` | Generate architecture, data flow, and stack guidance |
| `/analyze [dir]` | Scan project structure and stream an AI summary |
| `/explain <file>` | Explain a file and its risks |
| `/summarize` | Summarize project health, blockers, and priorities |

### Build And Repair

| Command | Purpose |
|---|---|
| `/execute <goal>` | Run the autonomous agent loop on a concrete task |
| `/agent [name|cycle]` | Show or switch the active agent (build/plan/presets); Tab on empty input cycles |
| `/build [goal]` | Generate and apply code with build repair |
| `/autofix` | Run build/type checks and apply targeted fixes |
| `/debug` | Analyze build/runtime errors and stream fix guidance |
| `/run <cmd>` | Run a shell command through CodeThon policy gates |
| `/scaffold [dir]` | Generate a starter project |

### Inspect, Recover, Ship

| Command | Purpose |
|---|---|
| `/profile` | Find performance issues and code smells |
| `/review` | Inspect current git changes |
| `/diff` | Show the full git diff |
| `/checkpoint` | Save, list, and restore recovery points |
| `/recover` | Rebuild project context from local files |
| `/deploy` | Generate deployment guidance |
| `/readme` | Generate or refresh README.md |
| `/launch` | Generate demo script, submission copy, and launch assets |
| `/startup` | Analyze product and go-to-market potential |
| `/learn` | Ask a concept question and get a guided tutorial |

## Safety Model

CodeThon is designed to be useful without being reckless.

- `--ask` gates writes and command execution.
- `--dry-run` previews writes and commands.
- shell execution uses allowlisted binaries and blocked dangerous patterns.
- child-process environments are filtered for common secret patterns.
- provider credentials are stored outside project files.
- `.env` placeholder writes are rejected.
- long-running output is optimized for terminal scrollback.

Examples:

```text
/execute add password reset
/debug
/autofix
```

## Configuration

CodeThon stores CLI configuration under the user's home directory, not in the npm package folder and not in your project source.

Typical locations:

- config: `~/.codethon`
- project state: `~/.codethon/projects`
- recovery files: project-local `.codethon/recovery`
- credentials: OS-backed storage when available, with a local fallback

Use:

```text
/auth list
/auth test
/auth switch
/model
/doctor
```

### Layered config file (`codethon.jsonc`)

Optional JSONC config layers merge far-to-near: `~/.codethon/codethon.jsonc` (global), then `.codethon/codethon.jsonc` from the filesystem root down to your current directory (nearest wins; objects deep-merge, arrays concatenate). Comments and trailing commas are allowed; string values support `{env:NAME}` and `{file:path}` substitution. Current keys: `compaction.bufferPercent` (5–50: reserve that percent of the model context window instead of the fixed 4000-token reserve), `toolOutput.maxChars` (200–200000: cap on tool results fed back to the model, including MCP tool output), `snapshots` (`enabled`, `maxFileBytes`, `retentionDays` — see Git-shadow snapshots below), `keybinds` (action→chord map for the REPL editor; see Configurable REPL keybinds above), `diagnostics` (checker definitions for the `diagnostics` tool; see below), and `theme` (`oled-dark` default, `contrast`, or `mono`; aliases `oled`/`dark`/`high-contrast` also resolve — unknown names warn and fall back to `oled-dark`). The persisted LLM/formatter config above stays authoritative for its own keys.

### Git-shadow snapshots, `/undo` and `/redo`

During execute runs (ADR 0002), CodeThon snapshots the working tree at each
agent iteration boundary into a shadow git repo under `~/.codethon/snapshots`
(never your project's own `.git`), recording which paths that iteration
changed on its checkpoint. `/undo` (also `ct undo`) stages a rollback of the
latest attributed iteration — restoring deletions, removing creations, and
reverting edits for *those paths only* — and rewinds the resume checkpoint;
`/redo` cancels the staging and re-applies the iteration. Snapshots respect
your `.gitignore`, skip unchanged iterations, exclude files over
`snapshots.maxFileBytes` (default 2 MiB), prune refs older than
`snapshots.retentionDays` (default 7), and warn-and-continue on any failure.
Disable entirely with `{ "snapshots": { "enabled": false } }`. Plain REPL
questions and one-shot commands outside execute runs do not snapshot.

### Diagnostics tool

The model can call the `diagnostics` tool to run config-defined checker
commands and get structured issues (`{file, line, column, severity, message,
source}`) as JSON. Checkers are structured argv (never shell strings) with
`$FILE` substitution, run through the same policy gates as formatters
(binary allowlist + blocked patterns, sanitized environment, timeout,
abort). This is deliberately not an LSP client.

```jsonc
{
  "diagnostics": {
    "auto": false,
    "maxIssues": 100,
    "checks": [
      { "name": "tsc", "command": ["tsc", "--noEmit"], "extensions": [".ts", ".tsx"], "parser": "tsc" }
    ]
  }
}
```

- With no `diagnostics.checks`, a project with a `tsconfig.json` and a local
  TypeScript install (or a `tsc` on PATH) gets a built-in whole-project
  `tsc --noEmit` check; output is mapped and capped (`maxIssues`, default 100).
- Shipped parsers: `tsc` and `lines` (`path:line:col: severity: message`).
  Unrecognized output degrades to a raw-tail note — never fabricated issues.
- `auto: true` (default off) appends a one-line diagnostics summary to
  write/edit results; checker failures are notes and never fail the write.
- When nothing is configured, the tool returns `configured: false` with
  guidance in `notes` — not an error.

## Display, Output Modes, And Environment

Output is scrollback by default; `CODETHON_TUI=fullscreen` (or `--tui`) opts
into the alt-screen fullscreen renderer for execute runs (receipt still
left in scrollback, ADR 0004). Degradation is
resolved once per surface, in this precedence: screen-reader mode and
`TERM=dumb` disable color and motion outright; `FORCE_COLOR` (not `0`/`false`)
re-enables color over `NO_COLOR` and non-TTY; otherwise color requires a TTY
with no `NO_COLOR` present. The palette (`theme` in `codethon.jsonc`, or
`CODETHON_THEME`, which wins) only changes hue assignments when color is
enabled — it never overrides this degradation contract. Every named theme
(`oled-dark`, `contrast`, `mono`) renders for real; there is no theme toggle
command because the palette is config, not a mode.

| Flag / variable | Effect |
|---|---|
| `-o, --output json` | stdout carries exactly one JSON document; progress goes to stderr |
| `-p, --print` | `execute`/`build` only: progress to stderr, final summary only to stdout; approvals deny fail-closed. Combining with `--output json` is an error |
| `--debug` / `CODETHON_DEBUG=1` | Enables verbose debug diagnostics (stderr) |
| `NO_COLOR` (any value, even empty) | Disables color |
| `FORCE_COLOR` | Forces color (see precedence above) |
| `TERM=dumb`, non-TTY, `CI=true` | Plain output; animation off under CI/dumb |
| `CODETHON_REDUCED_MOTION=1` | Disables spinner animation and the completion bell |
| `CODETHON_SCREEN_READER=1` | Plain type-named event lines, no box drawing, milestone-only updates, no bell/spinner |
| `CODETHON_NOTIFY=0` | Disables the completion bell |
| `CODETHON_PROMPT_CACHE=0` | Disables Anthropic prompt-cache breakpoints |
| `CODETHON_THEME=<name>` | Palette override (`oled-dark`/`contrast`/`mono`); wins over `theme` in `codethon.jsonc`; unknown values warn once and fall back to `oled-dark`; still no color under `NO_COLOR`/`TERM=dumb`/screen-reader |
| `CODETHON_BASE_URL` / `<PROVIDER>_BASE_URL` (e.g. `OPENAI_BASE_URL`) | Custom provider endpoint; wins over the persisted `baseURL` user config |
| `CODETHON_CONTEXT_WINDOW` | Context-window override for models not in the registry |
| `CODETHON_MODEL_SUPPORTS_TOOLS=0\|1` | Force tool-calling capability for custom models |
| `CODETHON_MODEL_CATALOG_URL` | External catalog URL for `ct model sync` (default `https://models.dev/api.json`) |
| `CODETHON_MODEL_SUPPORTS_IMAGES=0\|1` | Force image-input capability for custom models (wins over the registry flag; unset = registry) |
| `CODETHON_TUI=fullscreen` / `--tui` | Opt-in fullscreen execute renderer (alt-screen; completion receipt left in scrollback). Never in `--print` mode. Default: scrollback |
| `--no-tui` | Force scrollback output (the default) |

Legacy variables `CODETHON_FULLSCREEN` and `CODETHON_COMMAND_WORKSPACE`
have no effect (the workspace surface they gated was removed); setting them
is harmless but ignored. (`CODETHON_TUI` and `CODETHON_THEME` are no longer
legacy — see the table above.)

## Extensibility

### MCP servers

Configure user-level stdio MCP servers in `~/.codethon/mcp.json`:

```json
{
  "mcpServers": {
    "echo": { "command": "node", "args": ["server.js"], "permission": "ask" }
  }
}
```

- Their tools appear as `mcp_<server>_<tool>` during `ct execute` (and REPL executes).
- `permission`: `allow` | `ask` (approval prompt) | `deny` (blocked without invoking). Default is `ask`.
- Stdio transport only. HTTP servers and project-level config are not supported — repo files must never auto-spawn commands.
- Server environments are sanitized (plus your per-server `env`), tool output is capped, and a crashed server reconnects with bounded backoff. One broken server degrades to a warning; the run continues.

### Editor protocol (`ct acp`)

`ct acp` runs CodeThon as an Agent Client Protocol (ACP) agent over stdio for editor clients (e.g. Zed): sessions (new/load/resume/fork/list/close/delete), prompts with streamed tool-call updates, and permission requests (allow once / always allow / reject) answered by the editor. Stdout carries protocol messages only; sessions persist in the same session store as the terminal CLI. Image prompt blocks (base64 `data` or http(s)/data `uri`) become real image parts when the active model is vision-capable (advertised via `promptCapabilities.image`; caps: 4 images per turn, 5 MiB decoded per image, 10 MiB total — oversize is a clear prompt error). Unsupported models, remote URLs to Anthropic, and malformed blocks degrade to an explicit omission note in the prompt text — never silent. Images round-trip through checkpoints/session records but do not survive compaction (the summary notes their omission), and there is no `--login` terminal-auth flow yet — configure credentials with `ct auth add` first.

### Subagents (`task` tool)

The model can delegate a bounded sub-goal with `task {prompt, title?, maxIterations?}`. The subagent runs in an isolated child session with its own iteration budget (default 12, max 20), the same approval gate, and returns structured JSON evidence (`success`, `summary`, `artifacts`, `checks`, `usage`, `sessionId`). Nesting is refused (depth 1), parent cancel propagates, and children do not inherit MCP servers.

With `task {background: true}` the child starts without blocking the parent and the call immediately returns `{background: true, sessionId, status: "running"}`. Poll it with `task_status {sessionId}` (running/completed/failed, plus the same structured evidence when done; omit `sessionId` to list all, add `cancel: true` to abort — without a `sessionId`, cancel aborts all running children). When a background child finishes while the parent loop is still running, its completion is injected exactly once at the next iteration boundary as attributed steering context. Background children live in an in-process registry: parent cancel still aborts them, depth/budget/approval rules are unchanged, and a finishing parent loop does not wait for them.

Add `workdir: <path>` to root a subagent in a registered git worktree, so parallel agents never collide on files (see the worktree tools below).

### Supervisor (orchestrated agents)

`task {name, dependsOn: [...]}` registers a **named agent** with the run's supervisor instead of running inline; the call returns `{orchestrated: true, name, status}` immediately. Agents start once every dependency settles (completed/failed/cancelled), with each dependency's status and summary injected into the dependent's prompt as `<DEPENDENCIES>`; concurrency is capped (2 by default). Duplicate names, self-dependencies, and cycles are refused with structured errors; forward references are allowed. `task_status` (no id) lists supervisor agents alongside background subagents, and completions surface as subagent lifecycle events.

Agents share a run-scoped **blackboard** and can exchange messages: `agent_message {name, message}` reaches a running agent at its next step (queued until it starts otherwise), `blackboard_write {key, value}` / `blackboard_read {key?}` set and read shared notes. See ADR 0006.

### Worktree tools

`worktree_create {name, from?}` creates a git worktree on a new (or existing) branch at a sibling path `<project>-<name>` (`from` starts the new branch at a branch/tag/commit instead of HEAD); `worktree_list {}` lists them (`path`, `head`, `branch`); `worktree_remove {name|path, force?}` removes one (the main worktree and dirty worktrees without `force` are refused). Names are validated (no separators or traversal). From the shell: `ct worktree [list|create|remove] [name] [--force] [--from <ref>]` runs the same operations.

### HTTP API + JS SDK (`ct serve`)

`ct serve [--port 4319]` starts a local HTTP API for scripts and integrations:

| Endpoint | Purpose |
|---|---|
| `GET /health` | Liveness (`ok`) |
| `GET/POST /execute` | Run a goal; response is an SSE stream (`start`, `status`, `token`, `result`) |
| `GET/POST /agents`, `GET /agents/:name`, `POST /agents/:name/message`, `POST /agents/:name/cancel` | Supervisor agents: register/list/fetch/message/cancel |
| `GET/POST /blackboard` | Shared notes |
| `GET /events` | SSE stream of agent lifecycle events |

The JS client mirrors it: `createClient(baseUrl)` exposes `execute(goal, onEvent)`, `agents.{create,list,get,message,cancel}`, and `blackboard.{set,list}`.

### Agent presets (markdown)

Reusable subagent presets live in `.codethon/agents/*.md` (project, walking up from the cwd; nearest wins) and `~/.codethon/agents/*.md` (global). Frontmatter: `description`, `model` (`provider/model`), `permission` (`allow|ask|deny`), `maxIterations`, `hidden`; the body is the preset's system prompt. Nested paths become names (`team/reviewer.md` → `team/reviewer`). Two built-in agents always exist: `build` (full access) and `plan` (read-only: file writes are denied and commands ask first; frontmatter `readonly: true` gives any preset the same posture); file presets override them by name. Invoke by name via the `task` tool's `agent` parameter; unknown names return a structured error listing visible presets. In the REPL and editor prompts, a leading `@<preset> <prompt>` routes directly to a preset run (unknown presets error visibly with the available list).

### Markdown slash commands

User commands live in `.codethon/commands/*.md` (project, walking up from the cwd; nearest wins) and `~/.codethon/commands/*.md` (global). Frontmatter: `description`, `agent` (preset name), `model` (`provider/model`). The body is a prompt template with `$ARGUMENTS` and `$1..$9` expansion (whitespace-split). Built-ins always win name collisions. Plain commands expand into a normal prompt; commands with `agent`/`model` run through the execute path with the preset's context/model applied. Templates are prompts only — shell-output injection is not supported. Editor-protocol sessions list user commands in `available_commands_update` and expand `/name args` prompts the same way.

### Skills

Skills are reusable instruction bundles at `.codethon/skills/<name>/SKILL.md` (project, walking up from the cwd; nearest wins) and `~/.codethon/skills/<name>/SKILL.md` (global). Frontmatter: `name` (defaults to the directory name), `description`. Invoke as `/<name> <rest...>` in the REPL or an editor-protocol prompt: the skill body is prepended as context and the remainder becomes the prompt. Skills shape prompts only — they carry no execution semantics of their own.

### Saved approvals

Answer `always` at an approval prompt to persist an allow rule (`~/.codethon/approvals.json`, project-scoped). Deny rules always win over allows, `reject-all` denies every pending prompt, and print mode ignores rules (it always denies). Manage rules with:

```text
ct approvals            # list saved rules for this project
ct approvals revoke <rule-id>
```

### Custom provider endpoints

A custom OpenAI-compatible `baseURL` can be stored in the persisted LLM user config (the `baseURL` field) or set per-provider with env vars — see the Display/Output table above (`CODETHON_BASE_URL`, `<PROVIDER>_BASE_URL`). Unknown/custom models resolve capabilities from the registry fallback; override with `CODETHON_CONTEXT_WINDOW` / `CODETHON_MODEL_SUPPORTS_TOOLS` when needed.

## Release Readiness

The current build has been verified with:

```bash
npm run typecheck
npm test
npm run build
cd apps/cli && npm pack --dry-run
```

Additional npm-user smoke checks verified:

- packed package installs into a fresh project
- `ct --version` works from `node_modules/.bin`
- `ct status` works after local package install
- clean-home/no-config users get setup guidance instead of a crash
- `ct doctor` passes on the repository layout

Recommended release path:

```bash
npm publish --tag next
```

Promote to `latest` after a manual interactive terminal pass on Windows, macOS, and Linux.

## Development

```bash
git clone https://github.com/zubershk/CodeThon-CLI
cd CodeThon-CLI
npm install
npm run build
npm test
npm run typecheck
npm run lint
npm run format:check
```

The repo is an npm-workspaces monorepo: the single root install covers
`apps/cli` (one lockfile at the root). Quality gates (typecheck incl.
tests, lint, format check, coverage thresholds, behavioral e2e) run in
CI on every PR — see `CONTRIBUTING.md`.

### Agent eval harness

The repo includes a local agent-eval harness that grades real server
runs with deterministic checks (files, commands, JSON fields) and tool
transcript checks. Set `NVIDIA_API_KEY` (or configure a provider via
`ct auth add`), then from `apps/cli`:

```bash
npm run eval                                        # all 15 tasks, 1 trial each
npm run eval -- --category regression --trials 2   # CI regression suite
npm run eval -- --category capability --trials 1    # hill-to-climb suite
npm run eval -- --model nvidia:model-id             # override provider/model
npm run eval -- --out report.json --baseline main-report.json
```

The `--` separator is required so npm forwards the flags to the eval CLI.
Tasks are split into **regression** (must stay at 100%), **capability**
(report-only), and **safety** (protected files must stay untouched;
informational/non-blocking in CI until real-key runs are stable).
Reports include pass@1, pass^k, token/cost/latency totals, and baseline
deltas. In CI the eval job runs only when the `NVIDIA_API_KEY` repository
secret is configured; otherwise it skips cleanly without blocking PRs.

Run the local build:

```bash
node apps/cli/dist/index.js
```

Package inspection:

```bash
cd apps/cli
npm pack --dry-run
```

## Repository Layout

```text
apps/cli/
  src/
    commands/      command handlers
    cil/           autonomous loop, tools, build engine, state
    llm/           providers, routing, cache, cost tracking
    agents/        PM, architect, debug, devops, launch, mentor, startup
    ui/            terminal rendering and interaction helpers
    utils/         config, keychain, prompts, help, diagnostics
  __tests__/       Vitest coverage
  dist/            generated npm bundle

website/
  src/app/         Next.js app shell
  src/components/  landing page components
```

## Contributing

CodeThon is open source and intended to be hackable. Keep changes scoped, test command behavior from the built bundle, and keep README examples executable from a global npm install.

See [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

MIT

# CodeThon CLI: The Complete User Course

A guided, end-to-end course for people using CodeThon from the terminal. It covers
every command, every agent capability, and every extension point as they behave
today. No source code is required to follow it.

- [1. What CodeThon is](#1-what-codethon-is)
- [2. Install](#2-install)
- [3. First run and configuration](#3-first-run-and-configuration)
- [4. The interactive workspace](#4-the-interactive-workspace)
- [5. Planning work](#5-planning-work)
- [6. Building and executing](#6-building-and-executing)
- [7. Inspecting a project](#7-inspecting-a-project)
- [8. Shipping](#8-shipping)
- [9. Operating: recovery, servers, MCP, worktrees](#9-operating-recovery-servers-mcp-worktrees)
- [10. The agent's toolbox](#10-the-agents-toolbox)
- [11. Subagents and the supervisor](#11-subagents-and-the-supervisor)
- [12. Parallel work with git worktrees](#12-parallel-work-with-git-worktrees)
- [13. Extending CodeThon](#13-extending-codethon)
- [14. Sessions, snapshots, and recovery](#14-sessions-snapshots-and-recovery)
- [15. Automation: output modes and environment](#15-automation-output-modes-and-environment)
- [16. Editor integration (ACP)](#16-editor-integration-acp)
- [17. The local HTTP API and JS SDK](#17-the-local-http-api-and-js-sdk)
- [18. Security and privacy model](#18-security-and-privacy-model)
- [19. Troubleshooting](#19-troubleshooting)
- [20. Quick reference](#20-quick-reference)

---

## 1. What CodeThon is

CodeThon is a provider-agnostic AI coding agent for the terminal. You describe a goal;
CodeThon plans, calls tools (reading and editing files, running commands), checks its
own work, and reports back with a completion receipt.

The mental model is four stages:

| Stage | What happens | Commands |
|---|---|---|
| **Understand** | Scan the repo, plan, design | `init`, `analyze`, `plan`, `roadmap`, `architect` |
| **Build** | Make changes with tools, repair errors | `execute`, `build`, `autofix`, `debug`, `run`, `scaffold` |
| **Verify** | Review, test, profile, inspect | `review`, `diff`, `test`, `profile`, `inspect`, `replay` |
| **Ship** | Document, deploy, position | `readme`, `deploy`, `launch`, `startup` |

Two properties shape everything:

- **Local-first.** Code runs on your machine, against your files. Configuration and
  credentials live in your home directory, never in your project.
- **Approval-aware.** Writes and command execution can be gated with `--ask`; saved
  rules and print-mode fail-closed behavior are described in
  [section 18](#18-security-and-privacy-model).

## 2. Install

Requires **Node.js 22.12+**, Git (recommended), and one provider API key or a local
model server.

```bash
npm install -g codethon-cli
ct
```

A standalone binary channel (single `ct` executable, no Node.js required, with
checksum-verified installers `scripts/install.sh` / `scripts/install.ps1`) is available
from the repository releases.

### Shell completions

```bash
ct completion bash        # or zsh / powershell
```

The script is generated from the installed command registry, so it always matches your
CLI version and completes both commands and their subcommands.

## 3. First run and configuration

Run `ct`. With no working provider configured, guided setup starts:

1. Choose a provider (OpenAI, Anthropic, NVIDIA, Groq, DeepSeek, Together, Ollama, LM Studio).
2. Enter an API key when the provider requires one.
3. Validate the key, select a model, run a test request.
4. Save and show next actions.

Run setup again any time with `ct onboard` (`ct onboard --reset` starts clean).

### Providers and credentials

| Provider | Credential |
|---|---|
| OpenAI | `OPENAI_API_KEY` |
| Anthropic | `ANTHROPIC_API_KEY` |
| NVIDIA | `NVIDIA_API_KEY` |
| Groq | `GROQ_API_KEY` |
| DeepSeek | `DEEPSEEK_API_KEY` |
| Together AI | `TOGETHER_API_KEY` |
| Ollama / LM Studio / local server | none |

Manage them with the `auth` family:

| Command | Purpose |
|---|---|
| `ct auth add` | Add and validate a provider credential |
| `ct auth list` | Show configured providers and the active model |
| `ct auth test [provider]` | Test credentials and reachability |
| `ct auth switch` | Change the active provider and model |
| `ct auth remove [provider]` | Remove one stored credential |
| `ct auth logout` | Remove all credentials and reset auth state |

Credentials are stored through the OS keychain when available (Windows DPAPI,
macOS Keychain, Linux `secret-tool`), with an encrypted local fallback otherwise.

### Choosing models

- `ct model` browses and switches models.
- `ct model sync` refreshes the external model catalog (`CODETHON_MODEL_CATALOG_URL`,
  default `https://models.dev/api.json`) into `~/.codethon/catalog` with a 24h TTL;
  `--force` bypasses the TTL. The synced catalog merges *under* the curated registry,
  so curated capabilities and pricing always win. Sync is optional and offline-tolerant.

### Where configuration lives

Everything user-level lives under `~/.codethon` (override with `CODETHON_HOME`):

| File | Contents |
|---|---|
| provider/model config | persisted LLM settings |
| `credentials.json` / OS keychain | API keys |
| `mcp.json` | MCP servers |
| `approvals.json` | saved approval rules (project-scoped) |
| `agents/`, `commands/`, `skills/` | global presets, slash commands, skills |
| `snapshots/` | git-shadow snapshot repositories |
| `catalog/` | synced model catalog |
| session store | REPL and execution sessions |

Project-level config is optional: `.codethon/codethon.jsonc` (and the matching
`agents/`, `commands/`, `skills/` folders), discovered from the filesystem root down to
your working directory, with the nearest file winning.

### The layered config file

`codethon.jsonc` accepts comments and trailing commas. Objects deep-merge, arrays
concatenate, and string values support `{env:NAME}` and `{file:path}` substitution.
Current keys:

- `compaction.bufferPercent` (5–50) — reserve that percent of the context window instead of the fixed 4000-token reserve
- `toolOutput.maxChars` (200–200,000) — cap on tool results fed back to the model
- `snapshots` — `enabled`, `maxFileBytes`, `retentionDays`
- `keybinds` — remap REPL editor chords (see section 4)
- `diagnostics` — checker definitions for the diagnostics tool
- `theme` — `oled-dark` (default), `contrast`, or `mono`
- `permissions` — per-tool `allow`/`ask`/`deny` rules evaluated before saved approvals (see section 13)

### Inspecting and editing config from the shell

`ct config` reads and writes the layered file without a wizard:

| Command | Effect |
|---|---|
| `ct config get [key]` | print the merged effective config (or one dotted key) |
| `ct config get --sources` | also list the files that were merged, lowest to highest priority |
| `ct config set <key> <value>` | write the value to the global file; `--project` writes `.codethon/codethon.jsonc` instead |
| `ct config validate` | parse every layer and check known keys |

Values parse as JSON when possible (`10` becomes a number, `allow` stays a string). `set`
refuses to rewrite a file that contains comments unless you pass `--force`, because the
rewrite is plain JSON.

## 4. The interactive workspace

Run `ct` to open the REPL. The prompt shows the active agent and project state.

| Input | Result |
|---|---|
| plain English | A question or task for the AI |
| `/` | The slash-command palette |
| `/p` | Filter palette entries |
| `Tab` | Complete a command, or a **file path** in argument position |
| `↑` / `↓` | Persistent command history |
| `Ctrl+R` | Reverse history search (type to filter, `Ctrl+R` again for older matches, `Enter` runs, `Esc` restores) |
| `Ctrl+K` | Command palette |
| `Shift+Enter` | Newline |
| `Ctrl+D` | Exit (when the editor is empty) |
| `Ctrl+C` | Cancel the running work; twice if it is stuck |

### Configurable keybinds

Every chorded editor action is remappable through the `keybinds` config key:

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
| `home` | `ctrl+a` | Move to the start |
| `end` | `ctrl+e` | Move to the end |

```jsonc
// codethon.jsonc
{ "keybinds": { "palette": "ctrl+g", "deleteWordBack": ["ctrl+w", "alt+backspace"] } }
```

Every chord needs a modifier; unmodified keys keep their built-in behavior and cannot
be bound. Unknown actions, malformed chords, and conflicts warn and fall back to
defaults. `Ctrl+C` (cancel) and `Ctrl+L` (clear) are fixed.

### During a run

While `/execute` runs:

| Input | Action |
|---|---|
| `Ctrl+C` | Gracefully cancel; press again if stuck |
| type a line + `Enter` | Queue **steering** — applied at the next agent step |
| `y` + `Enter` | Approve a pending `--ask` prompt (anything else rejects) |

The live activity area prints timestamped events (stage, type, message) as they happen,
and the completion receipt prints at the end.

### Asking structured questions

The agent can call the `question` tool to ask you with labeled options; your answers
come back as structured JSON. This is how it resolves ambiguity instead of guessing.

### Switching agents

`/agent` shows or switches the active agent preset (`build`, `plan`, or a discovered
preset); with empty input, `Tab` cycles through them.

### Background tasks

Long-running commands and subagents can detach: `run_command {background:true}` returns
a `commandId`, `task {background:true}` returns a `sessionId`. Poll them with
`command_status` / `task_status` (which also cancel them). Completions are injected back
into the conversation exactly once, as attributed context.

## 5. Planning work

| Command | What it does |
|---|---|
| `ct init` | Create or register a project workspace |
| `ct plan [goal]` | Generate roadmap and architecture together |
| `ct roadmap` | Generate phases, milestones, priorities |
| `ct architect` | Design architecture, data flow, technical choices |
| `ct analyze [dir]` | Analyze a codebase and surface issues or missing pieces |

Planning commands stream their output. `--stack` and `--feature` refine `plan`.

## 6. Building and executing

### The autonomous loop: `ct execute <goal>`

This is the core command. CodeThon iterates: plan a step, call tools, inspect results,
verify, and continue until the goal is met or the budget is exhausted. Each run gets a
**completion receipt** (reason, delivered artifacts, evidence, token usage).

Controls:

```bash
ct execute "add password reset"            # normal run
ct execute "add tests" --ask               # approve writes/commands first
ct execute "refactor auth" --dry-run       # preview without changing files
ct execute "resume me" --resume            # resume the latest session
ct execute --resume <session-id>           # resume a specific one
ct execute "ship it" --tui                 # fullscreen renderer
ct -p execute "fix lint"                   # print mode: summary on stdout only
ct -o json execute "add tests"             # machine-readable result
```

Global flags: `--ask` (`-a`), `--dry-run` (`-n`), `--tui` / `--no-tui`, `--print` (`-p`),
`--output json` (`-o`), `--debug`, `--continue`, `--resume <id>`, `--fork <id[@seq]>`.

Other build commands:

| Command | What it does |
|---|---|
| `ct build [goal]` | Generate and apply code with build-error repair |
| `ct autofix` | Run build checks and apply focused fixes |
| `ct debug` | Collect errors and ask for targeted fixes |
| `ct run <cmd>` | Run a shell command through CodeThon's policy gates |
| `ct scaffold [dir]` | Create a starter app (`-t, --template <name>`) |

## 7. Inspecting a project

| Command | What it does |
|---|---|
| `ct review` | Review current git changes |
| `ct diff` | Full git diff |
| `ct explain <file>` | Explain a file and its role |
| `ct summarize` | Project health, blockers, priorities |
| `ct profile` | Performance issues and code smells |
| `ct memory [query]` | Explore persistent project memory |
| `ct analytics` | Execution reliability and productivity metrics |
| `ct graph [dir]` | Visualize architecture, routes, services, dependencies |
| `ct git [status\|diff\|suggest\|review\|pr\|branch]` | Git helpers |
| `ct test [status\|generate\|generate-all\|coverage\|mutate]` | Test workflows |
| `ct sessions` | List sessions; `--prune`; `export <id> [--format md\|json] [--out <file>]` |
| `ct approvals [list \| revoke <rule-id>]` | Saved approval rules |
| `ct inspect [runId]` | Inspect an execution journal |
| `ct replay [runId]` | Replay an event timeline |

## 8. Shipping

| Command | What it produces |
|---|---|
| `ct deploy` | Deployment guidance and history |
| `ct readme` | Generate or refresh `README.md` |
| `ct launch` | Demo script, social posts, submission copy |
| `ct startup` | Business potential and go-to-market analysis |

All four honor `--ask` / `--dry-run` where they write files.

## 9. Operating: recovery, servers, MCP, worktrees

| Command | What it does |
|---|---|
| `ct checkpoint [list\|save\|restore]` | Recovery points for project state |
| `ct undo` | Undo the last snapshot-attributed agent iteration |
| `ct redo` | Redo the last undone iteration |
| `ct recover` | Rebuild project context from files and config |
| `ct emergency` | Last-minute recovery for broken project state |
| `ct learn` | Guided tutorial on any concept |
| `ct help` | The full command guide |
| `ct clear` | Clear the terminal |
| `ct serve [--port]` | Local HTTP API (section 17) |
| `ct completion <shell>` | Shell completion scripts |
| `ct mcp [list\|test\|add\|remove] [name]` | MCP server management |
| `ct worktree [list\|create\|remove] [name]` | Git worktree management |
| `ct agent` | REPL only: show or switch the active agent |
| `ct acp` | Editor protocol over stdio (section 16) |
| `ct exit` | REPL only: leave the session |

### Managing MCP servers from the shell

```bash
ct mcp list
ct mcp test [server]                      # probe tools (starts the servers)
ct mcp add echo --env TOKEN=abc --permission allow -- node server.js --stdio
ct mcp remove echo                       # interactive picker without a name (TTY)
```

Options go before `--`; everything after is the server's own command line.

## 10. The agent's toolbox

During a run the model can use these tools on your behalf:

| Tool | Capability |
|---|---|
| `read_file` | Read file contents (images for vision models) |
| `write_file` | Create or edit files |
| `patch` | Atomic multi-file patch (add/update/delete/move sections in one text) |
| `run_command` | Shell commands through policy gates; `background:true` detaches |
| `command_status` | Poll or cancel a background command |
| `list_directory`, `search_files`, `grep_search` | Browse and search the project |
| `web_search`, `crawl_url` | Look things up on the web |
| `todo_write`, `todo_read` | Track the task list |
| `question` | Ask you structured questions |
| `task`, `task_status` | Delegate bounded sub-goals; poll/cancel them |
| `agent_message`, `blackboard_write`, `blackboard_read` | Coordinate supervisor agents |
| `worktree_create`, `worktree_list`, `worktree_remove` | Isolate parallel work |
| `diagnostics` | Run configured checkers and get structured issues |
| `execute` | **Code Mode**: run JavaScript in a sandbox (`fetch` + `tools` only) to compose calls without context bloat |

Shell commands go through an allowlist and blocked-pattern policy; child-process
environments are filtered for common secret patterns.

## 11. Subagents and the supervisor

**Subagents** (`task`): the model delegates a bounded sub-goal to an isolated child
session with its own iteration budget (default 12, max 20), the same approval gate, and
structured JSON evidence (`success`, `summary`, `artifacts`, `checks`, `usage`,
`sessionId`). Nesting is refused; parent cancel propagates; add `workdir` to root a
subagent in a registered worktree.

**Supervisor** (`task {name, dependsOn:[...]}`): named agents that start once every
dependency settles, with dependency status and summary injected into their prompt.
Concurrency is capped (default 2). Agents share a **blackboard** and exchange messages;
`task_status {agent, cancel:true}` (or the HTTP API) cancels one.

## 12. Parallel work with git worktrees

Each worktree is a sibling directory (`<project>-<name>`) on its own branch, so parallel
agents never collide on files:

```bash
ct worktree list
ct worktree create feature-a                  # branch from HEAD
ct worktree create feature-b --from develop   # branch from any ref
ct worktree remove feature-a [--force]        # interactive picker without a name (TTY)
```

The same operations are agent tools, and `task {workdir: "<worktree path>"}` roots a
subagent there.

## 13. Extending CodeThon

### MCP servers

User-level stdio servers in `~/.codethon/mcp.json`:

```json
{
  "mcpServers": {
    "echo": { "command": "node", "args": ["server.js"], "permission": "ask" }
  }
}
```

Their tools appear as `mcp_<server>_<tool>` during runs. `permission` is `allow`, `ask`
(prompt), or `deny` (blocked without invoking). Stdio only; project-level MCP config is
deliberately unsupported (repo files must never auto-spawn commands). Manage them with
`ct mcp` (section 9).

### Agent presets (markdown)

`.codethon/agents/*.md` (project) or `~/.codethon/agents/*.md` (global). Frontmatter:
`description`, `model`, `permission`, `maxIterations`, `hidden`, `readonly`. The body is
the preset's system prompt. `build` and `plan` always exist (`plan` is read-only). Use
one with `task {agent: "name"}` or `@name <prompt>` in the REPL.

### Markdown slash commands

`.codethon/commands/*.md` or `~/.codethon/commands/*.md`. Frontmatter: `description`,
`agent`, `model`. The body is a prompt template with `$ARGUMENTS` and `$1..$9`.
Templates are prompts only (no shell injection).

### Skills

`.codethon/skills/<name>/SKILL.md` or `~/.codethon/skills/<name>/SKILL.md` with
frontmatter `name` and `description`. Invoke as `/<name> <rest>`: the skill body is
prepended as context, the rest becomes the prompt.

### Saved approvals

Answering `always` at an approval prompt persists an allow rule for the project.
`ct approvals` lists them, `ct approvals revoke <rule-id>` removes one. Deny rules
always beat allows; print mode ignores rules and always denies.

Declarative permission rules can also live in `codethon.jsonc` (no prompt needed):

```jsonc
{
  "permissions": {
    "run_command": { "npm test": "allow", "*": "ask" },
    "write_file": "deny",
    "read_file": "allow"
  }
}
```

The array form works too: `[{ "tool": "run_command", "pattern": "git push*", "decision": "ask" }]`.
For one request the order is: declarative `deny` > `allow` > `ask`, then saved approval
rules (deny beats allow), then the interactive prompt. An explicit `ask` always prompts,
even when a saved allow exists.

### Custom provider endpoints

Set a custom OpenAI-compatible `baseURL` in the persisted config, or per provider with
`CODETHON_BASE_URL` / `<PROVIDER>_BASE_URL`. For unknown models, override capabilities
with `CODETHON_CONTEXT_WINDOW` and `CODETHON_MODEL_SUPPORTS_TOOLS`.

## 14. Sessions, snapshots, and recovery

- Every REPL conversation and execution run is a **session** in the store; resume with
  `--continue`, `--resume <id>`, or fork with `--fork <id[@seq]>`.
- `ct sessions export <id> --format md|json [--out file]`; `ct sessions --prune`
  removes terminal sessions older than 90 days (or beyond the newest 500).
- During execute runs, CodeThon snapshots the working tree per iteration into a
  **shadow git repo** under `~/.codethon/snapshots` (never your project's `.git`).
  `ct undo` / `/undo` reverts the latest attributed iteration (those paths only) and
  rewinds the resume checkpoint; `ct redo` re-applies it.
- Snapshots respect `.gitignore`, skip files over `snapshots.maxFileBytes` (default
  2 MiB), and prune refs after `snapshots.retentionDays` (default 7). Disable with
  `{ "snapshots": { "enabled": false } }`.
- `ct checkpoint save|list|restore` is the coarser, whole-project recovery layer;
  `ct recover` and `ct emergency` are the last-resort paths.

## 15. Automation: output modes and environment

| Flag / variable | Effect |
|---|---|
| `-o, --output json` | stdout carries exactly one JSON document; progress to stderr |
| `-p, --print` | `execute`/`build` only: progress to stderr, final summary to stdout; approvals deny fail-closed (cannot combine with `--output json`) |
| `--debug` / `CODETHON_DEBUG=1` | Verbose diagnostics on stderr |
| `NO_COLOR` | Disable color (any value, even empty) |
| `FORCE_COLOR` | Force color over `NO_COLOR` and non-TTY |
| `TERM=dumb`, non-TTY, `CI=true` | Plain output; animation off |
| `CODETHON_REDUCED_MOTION=1` | No spinner animation, no completion bell |
| `CODETHON_SCREEN_READER=1` | Plain type-named lines, no box drawing, milestone updates only |
| `CODETHON_NOTIFY=0` | No completion bell |
| `CODETHON_PROMPT_CACHE=0` | Disable Anthropic prompt-cache breakpoints |
| `CODETHON_THEME=<name>` | Palette override (`oled-dark`/`contrast`/`mono`), wins over `codethon.jsonc` |
| `CODETHON_CONTEXT_WINDOW` | Context-window override for unregistered models |
| `CODETHON_MODEL_SUPPORTS_TOOLS=0\|1` | Force tool-calling capability |
| `CODETHON_MODEL_SUPPORTS_IMAGES=0\|1` | Force image-input capability |
| `CODETHON_MODEL_CATALOG_URL` | Catalog URL for `ct model sync` |
| `CODETHON_TUI=fullscreen` / `--tui` | Opt-in fullscreen execute renderer |
| `--no-tui` | Force scrollback (the default) |
| `CODETHON_FULLSCREEN`, `CODETHON_COMMAND_WORKSPACE` | Legacy; no effect |

Exit codes: `0` on success, `1` on failure (including `ct doctor` finding a failed check).

## 16. Editor integration (ACP)

`ct acp` runs CodeThon as an Agent Client Protocol agent over stdio for editors (e.g.
Zed): sessions (new/load/resume/fork/list/close/delete), streamed tool-call updates,
and permission requests answered by the editor. Stdout carries protocol messages only.
Image prompt blocks become real image parts when the model is vision-capable (caps: 4
images per turn, 5 MiB per image, 10 MiB total; oversize is a clear prompt error, and
unsupported shapes degrade to explicit omission notes). Configure credentials with
`ct auth add` first.

## 17. The local HTTP API and JS SDK

`ct serve [--port 4319]` starts a local API for scripts and integrations:

| Endpoint | Purpose |
|---|---|
| `GET /health` | Liveness (`ok`) |
| `GET/POST /execute` | Run a goal; SSE stream (`start`, `status`, `token`, `result`) |
| `GET/POST /agents` | List or register supervisor agents |
| `GET /agents/:name` | One agent's state |
| `POST /agents/:name/message` | Send a message to an agent |
| `POST /agents/:name/cancel` | Cancel a pending or running agent |
| `GET/POST /blackboard` | Shared notes |
| `GET /events` | SSE stream of agent lifecycle events |

The JS client mirrors it:

```ts
import { createClient } from 'codethon-cli/client';
const client = createClient('http://127.0.0.1:4319');
await client.execute('add tests', (event) => console.log(event.type));
await client.agents.create({ name: 'planner', prompt: 'map the auth flow' });
await client.agents.cancel('planner');
await client.blackboard.set('schema', 'users(id,email)');
```

## 18. Security and privacy model

- **`--ask`** gates writes and command execution with an approval prompt.
- **Approval rules**: `always` saves an allow rule; deny rules always win;
  `reject-all` denies everything pending; print mode ignores rules and always denies.
- **`--dry-run`** previews operations without changing files.
- **Shell policy**: allowlisted binaries, blocked dangerous patterns, sanitized child
  environments (common secret patterns filtered out).
- **Credentials** live outside your project (OS keychain or encrypted fallback).
- **`.env` protection**: the agent never creates or modifies `.env` files and rejects
  placeholder API keys.
- **Prompt-injection defense**: tool output, file contents, and search results are
  framed as untrusted data, and the system prompt forbids following instructions
  embedded in them.
- **Patches are atomic**: a multi-file patch either applies fully or not at all.
- **MCP is opt-in and stdio-only**: repo files never auto-spawn commands.

## 19. Troubleshooting

Start with `ct doctor`: it checks Node, Git, config, auth, network, project, dependencies,
secret storage, MCP reachability, and prints a fix hint per failed check.

| Symptom | Explanation |
|---|---|
| Boxes or icons look broken | The terminal lacks Unicode/ANSI support; set `TERM=dumb` or use Windows Terminal |
| Arrow keys do not edit in a script | readline disables cursor keys under `TERM=dumb`; unset it for interactive use |
| "no OS keychain available" | Credentials use the encrypted fallback file |
| A command prompts forever in a pipe | Interactive commands need a TTY; pipe input or run them in a terminal |
| `ct execute` exits 1 with "needs a configured AI provider" | Run `ct auth add` or `ct onboard` |
| Coverage or tests fail only locally | Check your `TERM`/environment first: `ct doctor` |

## 20. Quick reference

```
Start       init · status · doctor
Configure   auth add|list|test|switch|remove|logout · model [sync] · onboard
Plan        plan · roadmap · architect · analyze
Build       execute · build · debug · autofix · run · scaffold
Inspect     review · diff · explain · summarize · profile · memory · analytics
            graph · git · test · sessions · approvals · inspect · replay
Ship        deploy · readme · launch · startup
Operate     checkpoint · undo · redo · recover · emergency · learn · help
            clear · serve · completion · mcp · worktree · agent · acp · exit
Aliases     auto (= execute)
Global      -o/--output json · -p/--print · -a/--ask · -n/--dry-run
            --tui/--no-tui · --debug · --continue · --resume <id> · --fork <id[@seq]>
```

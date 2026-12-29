# CodeThon CLI

Provider-agnostic AI coding agent for the terminal. CodeThon helps you configure a model, understand a repo, plan the work, execute concrete tasks, recover from failures, and ship from one CLI.

```bash
npm install -g codethon-cli
ct
```

Current package: `codethon-cli` (latest version: https://www.npmjs.com/package/codethon-cli)

## Install

```bash
npm install -g codethon-cli
ct
```

Requirements: Node.js 22 or newer, Git (recommended for repository-aware workflows), and one hosted provider API key or a local model server.

A standalone binary channel (single `ct` executable, no Node.js required, checksum-verified installers `scripts/install.sh` / `scripts/install.ps1`) is documented in the repository README under "Standalone binary".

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

1. Choose OpenAI, Anthropic, NVIDIA, Groq, DeepSeek, Together, Ollama, or LM Studio.
2. Enter an API key when the provider requires one.
3. Validate the key.
4. Select a model.
5. Run a test request.
6. Save config and show next actions.

CodeThon stores configuration in the user's home directory, not inside the npm package folder and not inside your source tree.

## Capabilities

Everything below ships today in the terminal CLI:

| Area              | Capability                                                                                                                                       |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Build**         | Autonomous execute loop with verified completion receipts; self-healing builds (`/build`, `/autofix`)                                            |
| **Agents**        | Subagents (foreground/background), dependency-ordered supervisor fleets, agent presets, plan mode                                                |
| **Isolation**     | Git worktrees for parallel agents; git-shadow snapshots with `/undo` and `/redo`                                                                 |
| **Tools**         | Guarded shell (allowlist + blocked patterns), atomic multi-file patches, structured questions, image reads for vision models, diagnostics, todos |
| **Code Mode**     | `execute` runs JavaScript in a sandbox (only `fetch` + `tools`) to compose calls without context bloat                                           |
| **Sessions**      | Persistent REPL sessions, resume/continue/fork, export (md/json)                                                                                 |
| **Integrations**  | MCP servers, Agent Client Protocol (`ct acp`) for editors, HTTP API + SSE (`ct serve`) with a JS SDK                                             |
| **Extensibility** | Markdown agent presets, slash commands, skills                                                                                                   |
| **Providers**     | OpenAI, Anthropic, NVIDIA, Groq, DeepSeek, Together, Ollama, LM Studio, any OpenAI-compatible endpoint; `ct model sync` for the external catalog |
| **UX**            | Themes, configurable keybinds, opt-in fullscreen (`--tui`), screen-reader/NO_COLOR/reduced-motion degradation                                    |
| **Distribution**  | npm (primary); standalone SEA binaries with checksum-verified installers                                                                         |

## Full documentation

This page covers install, first run, and the surfaces every user touches. The
complete documentation lives in the repository README (single source of truth —
this page intentionally does not duplicate it):

**https://github.com/zubershk/CodeThon-CLI#readme**

A guided end-to-end course covering every command and feature is in
[`docs/USER-GUIDE.md`](https://github.com/zubershk/CodeThon-CLI/blob/main/docs/USER-GUIDE.md).

It includes: use cases, the terminal UI, interactive mode and common
workflows, execute controls (cancel/steering/approvals), the full commands
reference, providers and the `ct model sync` catalog, the safety model,
configuration (`codethon.jsonc`, git-shadow snapshots, the diagnostics tool),
and the complete extensibility guide (editor protocol, supervisor agents,
worktree tools, HTTP API + JS SDK, presets, slash commands, skills).

## Configurable REPL keybinds

The chorded editor actions below are remappable via the layered-config
`keybinds` map (see the configuration docs in the repository README). Defaults
shown are the historical chords; with no `keybinds` config the editor behaves
exactly as before.

| Action              | Default chord(s)          | Effect                                              |
| ------------------- | ------------------------- | --------------------------------------------------- |
| `palette`           | `ctrl+k`                  | Open the command palette                            |
| `exit`              | `ctrl+d`                  | Exit the REPL when the editor is empty              |
| `newline`           | `shift+enter`             | Insert a newline                                    |
| `deleteWordBack`    | `ctrl+w`, `alt+backspace` | Delete the word before the cursor                   |
| `wordLeft`          | `alt+b`                   | Move one word left                                  |
| `wordRight`         | `alt+f`                   | Move one word right                                 |
| `deleteWordForward` | `alt+d`                   | Delete the word after the cursor                    |
| `killToStart`       | `ctrl+u`                  | Delete everything before the cursor                 |
| `home`              | `ctrl+a`                  | Move to the start (the `Home` key always works too) |
| `end`               | `ctrl+e`                  | Move to the end (the `End` key always works too)    |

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

| Flag / variable                                                      | Effect                                                                                                                                                                                                    |
| -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `-o, --output json`                                                  | stdout carries exactly one JSON document; progress goes to stderr                                                                                                                                         |
| `-p, --print`                                                        | `execute`/`build` only: progress to stderr, final summary only to stdout; approvals deny fail-closed. Combining with `--output json` is an error                                                          |
| `--debug` / `CODETHON_DEBUG=1`                                       | Enables verbose debug diagnostics (stderr)                                                                                                                                                                |
| `NO_COLOR` (any value, even empty)                                   | Disables color                                                                                                                                                                                            |
| `FORCE_COLOR`                                                        | Forces color (see precedence above)                                                                                                                                                                       |
| `TERM=dumb`, non-TTY, `CI=true`                                      | Plain output; animation off under CI/dumb                                                                                                                                                                 |
| `CODETHON_REDUCED_MOTION=1`                                          | Disables spinner animation and the completion bell                                                                                                                                                        |
| `CODETHON_SCREEN_READER=1`                                           | Plain type-named event lines, no box drawing, milestone-only updates, no bell/spinner                                                                                                                     |
| `CODETHON_NOTIFY=0`                                                  | Disables the completion bell                                                                                                                                                                              |
| `CODETHON_PROMPT_CACHE=0`                                            | Disables Anthropic prompt-cache breakpoints                                                                                                                                                               |
| `CODETHON_THEME=<name>`                                              | Palette override (`oled-dark`/`contrast`/`mono`); wins over `theme` in `codethon.jsonc`; unknown values warn once and fall back to `oled-dark`; still no color under `NO_COLOR`/`TERM=dumb`/screen-reader |
| `CODETHON_BASE_URL` / `<PROVIDER>_BASE_URL` (e.g. `OPENAI_BASE_URL`) | Custom provider endpoint; wins over the persisted `baseURL` user config                                                                                                                                   |
| `CODETHON_CONTEXT_WINDOW`                                            | Context-window override for models not in the registry                                                                                                                                                    |
| `CODETHON_MODEL_SUPPORTS_TOOLS=0\|1`                                 | Force tool-calling capability for custom models                                                                                                                                                           |
| `CODETHON_MODEL_CATALOG_URL`                                         | External catalog URL for `ct model sync` (default `https://models.dev/api.json`)                                                                                                                          |
| `CODETHON_MODEL_SUPPORTS_IMAGES=0\|1`                                | Force image-input capability for custom models (wins over the registry flag; unset = registry)                                                                                                            |
| `CODETHON_TUI=fullscreen` / `--tui`                                  | Opt-in fullscreen execute renderer (alt-screen; completion receipt left in scrollback). Never in `--print` mode. Default: scrollback                                                                      |
| `--no-tui`                                                           | Force scrollback output (the default)                                                                                                                                                                     |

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
- Manage them from the shell: `ct mcp list|test|add|remove`.

### The rest of the surface

Each of these is documented in full in the repository README:

- **Editor protocol** — `ct acp` runs CodeThon as an ACP agent over stdio for editor clients (sessions, streamed tool calls, editor-answered permissions).
- **Subagents** — the model delegates bounded sub-goals with `task {prompt, ...}`; `background: true` detaches them, `task_status` polls/cancels, and completions re-inject as steering.
- **Supervisor agents** — `task {name, dependsOn}` builds dependency-ordered agent fleets with a shared blackboard, messaging, and cancel.
- **Worktree tools** — `worktree_create/list/remove` tools and `ct worktree [list|create|remove] [name] [--force] [--from <ref>]` isolate parallel agents in git worktrees.
- **HTTP API + JS SDK** — `ct serve` exposes execute/agents/blackboard over HTTP+SSE; `createClient(baseUrl)` mirrors it.
- **Presets, slash commands, skills** — markdown bundles under `.codethon/` (project) and `~/.codethon/` (global).

### Saved approvals

Answer `always` at an approval prompt to persist an allow rule (`~/.codethon/approvals.json`, project-scoped). Deny rules always win over allows, `reject-all` denies every pending prompt, and print mode ignores rules (it always denies). Manage rules with:

```text
ct approvals            # list saved rules for this project
ct approvals revoke <rule-id>
```

### Custom provider endpoints

A custom OpenAI-compatible `baseURL` can be stored in the persisted LLM user config (the `baseURL` field) or set per-provider with env vars — see the Display/Output table above (`CODETHON_BASE_URL`, `<PROVIDER>_BASE_URL`). Unknown/custom models resolve capabilities from the registry fallback; override with `CODETHON_CONTEXT_WINDOW` / `CODETHON_MODEL_SUPPORTS_TOOLS` when needed.

## License

MIT

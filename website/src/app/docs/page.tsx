import type { Metadata } from "next";
import Link from "next/link";
import {
  ArrowLeft,
  Check,
  Code2,
  FileText,
  KeyRound,
  PackageCheck,
  ShieldCheck,
  Terminal,
  Workflow,
} from "lucide-react";

export const metadata: Metadata = {
  title: "Documentation",
  description:
    "Complete CodeThon CLI documentation covering installation, onboarding, slash commands, provider setup, execution, analysis, profiling, recovery, safety, and publishing workflows.",
  alternates: {
    canonical: "/docs",
  },
};

const commandGroups = [
  {
    title: "Setup",
    commands: [
      ["/onboard", "Run the full first-run provider setup wizard."],
      ["/auth add", "Add and validate provider credentials."],
      ["/auth list", "Show configured providers and active model."],
      ["/auth test [provider]", "Verify provider credentials and reachability."],
      ["/auth switch", "Switch active provider and model."],
      ["/model", "Browse available models and update the active model."],
      ["/doctor", "Run local environment, config, network, auth, and project checks."],
    ],
  },
  {
    title: "Plan And Understand",
    commands: [
      ["/init", "Create or register a project workspace."],
      ["/plan [goal]", "Stream roadmap and architecture generation."],
      ["/roadmap", "Generate project phases, milestones, and priorities."],
      ["/architect", "Design architecture, data flow, and technical choices."],
      ["/analyze [dir]", "Scan project structure and stream an AI summary."],
      ["/explain <file>", "Explain a file's purpose, risks, and architecture role."],
      ["/summarize", "Summarize project health, blockers, and next actions."],
    ],
  },
  {
    title: "Build And Repair",
    commands: [
      ["/execute <goal>", "Run the autonomous OLED workspace with mission feed, trace, context, diff, and receipt."],
      ["/build [goal]", "Generate and apply code with build-error repair."],
      ["/autofix", "Run build/type checks and apply targeted fixes."],
      ["/debug", "Analyze errors and stream fix guidance."],
      ["/run <cmd>", "Run a shell command through CodeThon policy gates."],
      ["/scaffold [dir]", "Generate a starter project from templates."],
    ],
  },
  {
    title: "Inspect, Recover, Ship",
    commands: [
      ["/profile", "Find performance issues and maintainability risks."],
      ["/review", "Inspect current git changes."],
      ["/diff", "Show the full git diff."],
      ["/checkpoint", "Save, list, and restore recovery points."],
      ["/recover", "Rebuild project context from local files."],
      ["/inspect [runId]", "Inspect a saved execution journal."],
      ["/replay [runId]", "Replay a run's event timeline."],
      ["/memory [query]", "Explore persistent project memory."],
      ["/analytics", "Show execution reliability and productivity metrics."],
      ["/graph [dir]", "Visualize repository structure and dependency signals."],
      ["/deploy", "Generate deployment guidance."],
      ["/readme", "Generate or refresh README.md."],
      ["/launch", "Generate demo script, submission copy, and launch assets."],
      ["/startup", "Analyze product and go-to-market potential."],
      ["/learn", "Ask a concept question and get a guided tutorial."],
    ],
  },
];

const providers = [
  ["OpenAI", "OPENAI_API_KEY", "Strong general coding and tool-use workflows."],
  ["Anthropic", "ANTHROPIC_API_KEY", "Long-context reasoning and doc-heavy projects."],
  ["NVIDIA", "NVIDIA_API_KEY", "Free-tier friendly hosted open models."],
  ["Groq", "GROQ_API_KEY", "Fast hosted inference for quick builder loops."],
  ["DeepSeek", "DEEPSEEK_API_KEY", "Reasoning-heavy planning and implementation."],
  ["Together AI", "TOGETHER_API_KEY", "Broad hosted open-model catalog."],
  ["Ollama", "none", "Private local runtime at localhost."],
  ["LM Studio / local server", "none", "OpenAI-compatible local server workflows."],
];

const slashCommands = [
  ["/", "Open slash-command suggestions."],
  ["/p", "Filter matching commands such as /plan and /profile."],
  ["/help", "Show categorized help inside the REPL."],
  ["/init", "Create or register the active project workspace."],
  ["/plan", "Stream roadmap and architecture output."],
  ["/execute <goal>", "Run the autonomous execution workspace."],
  ["/analyze", "Show analysis stages and stream the project summary."],
  ["/profile", "Run static performance and maintainability profiling."],
  ["/inspect", "Inspect the latest execution journal."],
  ["/replay", "Replay the latest event timeline."],
];

const safetyItems = [
  "Use --ask to require approval before writes and command execution.",
  "Use --dry-run to preview writes and commands.",
  "Shell execution is constrained by allowlisted binaries and blocked dangerous patterns.",
  "Child-process environments are filtered for common secret names.",
  "Provider credentials are stored outside project files.",
  "Recovery checkpoints can save, list, and restore project snapshots.",
];

const executionControls = [
  ["Ctrl+C", "Cancel the active execution gracefully. A second deliberate press force-quits only if the command is stuck."],
  ["Enter", "While a run is active, type a line to queue steering — it is applied at the next agent step."],
  ["y + Enter", "Approve a pending --ask prompt (anything else rejects)."],
  ["Tab", "Complete the current suggestion; on empty input it cycles the active agent (build/plan/presets)."],
  ["Ctrl+K", "Open the command palette in the REPL editor."],
  ["Shift+Enter", "Insert a newline without submitting."],
  ["Esc", "Close suggestions or the active palette."],
  ["Ctrl+D", "Exit the REPL."],
];

const docsNavItems = [
  ["Quick start", "#quick-start"],
  ["Product overview", "#product"],
  ["Onboarding", "#onboarding"],
  ["Interactive REPL", "#repl"],
  ["Commands", "#commands"],
  ["Providers", "#providers"],
  ["Execution", "#execution"],
  ["Orchestration & API", "#orchestration"],
  ["Analysis", "#analysis"],
  ["Safety", "#safety"],
  ["Configuration", "#configuration"],
  ["Extensibility", "#extensibility"],
  ["Distribution", "#distribution"],
  ["Publishing", "#publishing"],
];

const capabilityRows = [
  ["Build", "Autonomous execute loop with verified completion receipts; self-healing builds (/build, /autofix)."],
  ["Agents", "Subagents (foreground/background), dependency-ordered supervisor fleets, agent presets, plan mode."],
  ["Isolation", "Git worktrees for parallel agents; git-shadow snapshots with /undo and /redo."],
  ["Tools", "Guarded shell, atomic multi-file patches, structured questions, image reads, diagnostics, todos."],
  ["Code Mode", "execute runs JavaScript in a sandbox (fetch + tools only) to compose calls without context bloat."],
  ["Sessions", "Persistent REPL sessions, resume/continue/fork, export (md/json)."],
  ["Integrations", "MCP servers, Agent Client Protocol (ct acp), HTTP API + SSE (ct serve) with a JS SDK."],
  ["Providers", "OpenAI, Anthropic, NVIDIA, Groq, DeepSeek, Together, Ollama, LM Studio, any OpenAI-compatible endpoint."],
  ["UX", "Themes, configurable keybinds, opt-in fullscreen, screen-reader/NO_COLOR/reduced-motion degradation."],
];

function Section({
  id,
  title,
  eyebrow,
  children,
}: {
  id: string;
  title: string;
  eyebrow: string;
  children: React.ReactNode;
}) {
  return (
    <section id={id} className="docs-section">
      <p className="docs-kicker">{eyebrow}</p>
      <h2>{title}</h2>
      {children}
    </section>
  );
}

export default function DocsPage() {
  return (
    <main className="min-h-screen overflow-x-hidden bg-black text-white">
      <header className="border-b border-white/10 bg-black/82 backdrop-blur-xl">
        <nav className="mx-auto flex h-16 w-full max-w-7xl items-center justify-between gap-3 px-4 sm:px-5 lg:px-8">
          <Link href="/" className="flex min-w-0 items-center gap-2 font-semibold">
            <span className="brand-mark">
              <Terminal className="h-4 w-4" />
            </span>
            <span className="truncate">CodeThon CLI Docs</span>
          </Link>
          <Link href="/" className="icon-link">
            <ArrowLeft className="h-4 w-4" />
            Home
          </Link>
        </nav>
      </header>

      <section className="hero-oled relative overflow-hidden px-5 py-16 lg:px-8">
        <div className="scanline" />
        <div className="docs-hero-inner relative z-10 mx-auto min-w-0">
          <p className="eyebrow-pill">
            <FileText className="h-3.5 w-3.5" />
            Complete builder documentation
          </p>
          <h1 className="mt-6 max-w-5xl text-4xl font-semibold leading-[1.03] tracking-normal sm:text-6xl lg:text-7xl">
            <span className="docs-title-line">Build with</span>{" "}
            <span className="docs-title-line">CodeThon CLI</span>{" "}
            <span className="docs-title-line">from first setup</span>{" "}
            <span className="docs-title-line">to shipped project.</span>
          </h1>
          <p className="mt-7 max-w-3xl text-lg leading-8 text-white/66">
            This guide covers installation, provider setup, slash-command navigation,
            project initialization, planning, autonomous execution, analysis, profiling,
            recovery, security controls, and release checks.
          </p>
          <div className="docs-stat-grid mt-8 grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {[
              ["Install", "npm install -g codethon-cli"],
              ["Start", "ct"],
              ["Initialize", "/init"],
              ["Execute", "/execute <goal>"],
            ].map(([label, value]) => (
              <div key={label} className="docs-stat">
                <span>{label}</span>
                <code>{value}</code>
              </div>
            ))}
          </div>
        </div>
      </section>

      <div className="mx-auto grid w-full max-w-7xl min-w-0 grid-cols-1 gap-8 px-4 py-12 sm:px-5 sm:py-16 lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-10 lg:px-8">
        <div className="docs-mobile-nav lg:hidden">
          <Link href="/">Home</Link>
          {docsNavItems.map(([label, href]) => (
            <a key={href} href={href}>
              {label}
            </a>
          ))}
        </div>

        <aside className="hidden lg:block">
          <div className="sticky top-24 rounded-lg border border-white/10 bg-white/[0.035] p-4">
            <p className="mb-3 text-sm font-semibold text-white">On this page</p>
            <div className="grid gap-2 text-sm text-white/58">
              {docsNavItems.map(([label, href]) => (
                <a key={href} href={href} className="transition hover:text-white">
                  {label}
                </a>
              ))}
            </div>
          </div>
        </aside>

        <div className="min-w-0 space-y-8">
          <Section id="quick-start" eyebrow="Quick Start" title="Install and open the builder workspace.">
            <p>
              CodeThon is distributed as the `codethon-cli` npm package. Install it
              globally, then run `ct` from any project directory.
            </p>
            <pre><code>{`npm install -g codethon-cli
ct`}</code></pre>
            <p>
              If no provider is configured, CodeThon opens guided setup before entering
              the interactive workspace. After `ct` opens, use slash commands like
              `/init`, `/plan`, `/execute`, `/analyze`, and `/profile`.
            </p>
          </Section>

          <Section id="product" eyebrow="Product Overview" title="One terminal workspace for planning, building, and shipping.">
            <p>
              CodeThon CLI is an open-source AI coding agent for the terminal, built for
              developers, hackathon teams, and maintainers who want a local-first workflow
              instead of a browser-only coding chat. It runs on Node.js 20+ and keeps
              configuration and sessions outside your project source.
            </p>
            <div className="docs-grid">
              {capabilityRows.map(([area, detail]) => (
                <div key={area} className="docs-row">
                  <code>{area}</code>
                  <span>{detail}</span>
                </div>
              ))}
            </div>
            <article className="docs-card mt-5">
              <h3>Common use cases</h3>
              <ul className="mt-3">
                <li>Hackathons and prototypes: <code>/plan</code> then <code>/execute</code> from idea to scaffold.</li>
                <li>Everyday repo work: ask in the REPL or delegate bounded sub-goals to subagents.</li>
                <li>Parallel agent fleets: supervisor agents with dependencies, each in its own worktree.</li>
                <li>CI and automation: drive runs over HTTP (<code>ct serve</code>) or embed the JS SDK.</li>
                <li>Recovery-first shipping: snapshots, undo/redo, and resumable sessions.</li>
              </ul>
            </article>
          </Section>

          <Section id="onboarding" eyebrow="Onboarding" title="Configure a provider without opening source files.">
            <p>
              First-run setup is designed for global npm users. It does not require
              editing `.env` files or browsing the repository source.
            </p>
            <ul>
              <li>Choose a hosted provider or local model runtime.</li>
              <li>View provider purpose and API-key guidance.</li>
              <li>Enter and validate the credential.</li>
              <li>Select the default model.</li>
              <li>Run a small test request.</li>
              <li>Save the configuration outside the project repo.</li>
            </ul>
          </Section>

          <Section id="repl" eyebrow="Interactive REPL" title="Use slash commands or plain English.">
            <p>
              Running `ct` with no command opens the interactive workspace. Use `/` for
              command discovery and `/p` to narrow to planning/profile commands.
            </p>
            <div className="docs-grid">
              {slashCommands.map(([command, description]) => (
                <div key={command} className="docs-row">
                  <code>{command}</code>
                  <span>{description}</span>
                </div>
              ))}
            </div>
          </Section>

          <Section id="commands" eyebrow="Commands" title="Everything the CLI can do.">
            <div className="space-y-5">
              {commandGroups.map((group) => (
                <article key={group.title} className="docs-card">
                  <h3>{group.title}</h3>
                  <div className="mt-4 grid gap-3">
                    {group.commands.map(([command, description]) => (
                      <div key={command} className="docs-row">
                        <code>{command}</code>
                        <span>{description}</span>
                      </div>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          </Section>

          <Section id="providers" eyebrow="Providers" title="Use hosted APIs or local models.">
            <div className="docs-table">
              {providers.map(([name, key, notes]) => (
                <div key={name} className="docs-table-row">
                  <strong>{name}</strong>
                  <code>{key}</code>
                  <span>{notes}</span>
                </div>
              ))}
            </div>
          </Section>

          <Section id="execution" eyebrow="Execution Loop" title="Give the agent a concrete task.">
            <p>
              `/execute` runs the autonomous agent loop in scrollback: a live trace of
              iterations, tool calls and results, approval prompts, steering, and a final
              completion receipt. Checkpoints make runs resumable; git-shadow snapshots
              back `/undo` and `/redo`. Pass `--tui` (or `CODETHON_TUI=fullscreen`) for the
              opt-in fullscreen renderer.
            </p>
            <pre><code>{`/execute implement the pricing page and add tests
/inspect
/replay
/debug
/autofix`}</code></pre>
            <article className="docs-card mt-5">
              <h3>Controls while a run is active</h3>
              <div className="mt-4 grid gap-3">
                {executionControls.map(([shortcut, description]) => (
                  <div key={shortcut} className="docs-row">
                    <code>{shortcut}</code>
                    <span>{description}</span>
                  </div>
                ))}
              </div>
            </article>
          </Section>

          <Section id="orchestration" eyebrow="Orchestration & API" title="Parallel agents, shared state, and a scriptable surface.">
            <p>
              Beyond single-agent runs, CodeThon supervises named agents with dependencies,
              keeps them isolated in git worktrees, and lets them exchange messages and notes.
            </p>
            <div className="docs-grid">
              {[
                ["task {name, dependsOn}", "Register a named agent; it starts once its dependencies settle. Dependencies' status and summary are injected into its prompt."],
                ["task_status", "List or inspect supervisor agents and background subagents; cancel by id."],
                ["agent_message", "Send a message to a running agent (injected at its next step) or queue it for a pending one."],
                ["blackboard_write / blackboard_read", "Shared run-scoped notes every agent can read and update."],
                ["worktree_create / worktree_list / worktree_remove", "Isolate parallel agents in sibling git worktrees; task accepts workdir."],
                ["execute", "Code Mode sandbox: compose tool calls in JavaScript without stuffing every intermediate result into context."],
              ].map(([name, detail]) => (
                <div key={name} className="docs-row">
                  <code>{name}</code>
                  <span>{detail}</span>
                </div>
              ))}
            </div>
            <article className="docs-card mt-5">
              <h3>ct serve: HTTP API + JS SDK</h3>
              <p className="mt-2">
                Start the local API with <code>ct serve</code> (default port 4319) and drive
                runs from any script or integration.
              </p>
              <div className="mt-4 grid gap-3">
                {[
                  ["GET /health", "Liveness check."],
                  ["GET/POST /execute", "Run a goal; the response is an SSE stream (start, status, token, result)."],
                  ["GET/POST /agents", "List or register supervisor agents."],
                  ["GET /agents/:name", "Fetch one agent's state."],
                  ["POST /agents/:name/message", "Send a message to an agent."],
                  ["POST /agents/:name/cancel", "Cancel a pending or running agent."],
                  ["GET/POST /blackboard", "Read or write shared notes."],
                  ["GET /events", "SSE stream of agent lifecycle events."],
                ].map(([endpoint, detail]) => (
                  <div key={endpoint} className="docs-row">
                    <code>{endpoint}</code>
                    <span>{detail}</span>
                  </div>
                ))}
              </div>
              <pre className="mt-4"><code>{`ct serve --port 4319
curl -N "http://127.0.0.1:4319/execute?goal=add+tests"
curl -X POST http://127.0.0.1:4319/agents \\
  -H "Content-Type: application/json" \\
  -d '{"name":"planner","prompt":"map the auth flow"}'`}</code></pre>
              <p className="mt-3">
                The JS client (<code>src/client.ts</code>, <code>createClient</code>) mirrors these
                endpoints: <code>execute(goal, onEvent)</code>,
                <code>agents.{"{create,list,get,message,cancel}"}</code>, and
                <code>blackboard.{"{set,list}"}</code>.
              </p>
            </article>
          </Section>

          <Section id="analysis" eyebrow="Analysis And Profiling" title="Understand what the agent sees.">
            <p>
              `/analyze` shows the stages it is running and streams a formatted AI
              summary. `/profile` scans source files for complexity, deep nesting,
              long functions, memory leaks, N+1 patterns, and bundle-size risks.
            </p>
            <pre><code>{`/analyze
/profile
/summarize`}</code></pre>
          </Section>

          <Section id="safety" eyebrow="Safety" title="Keep agentic workflows controlled.">
            <div className="grid gap-3">
              {safetyItems.map((item) => (
                <div key={item} className="check-row">
                  <ShieldCheck className="h-4 w-4 text-[#74d7ff]" />
                  <span>{item}</span>
                </div>
              ))}
            </div>
          </Section>

          <Section id="configuration" eyebrow="Configuration" title="Know where state lives.">
            <p>
              CodeThon stores CLI state outside the project source. Project recovery
              snapshots are local to the project when needed.
            </p>
            <div className="docs-grid">
              <div className="docs-row"><code>~/.codethon</code><span>Global CLI config and project state.</span></div>
              <div className="docs-row"><code>~/.codethon/projects</code><span>Tracked CodeThon project metadata.</span></div>
              <div className="docs-row"><code>.codethon/recovery</code><span>Project-local recovery snapshots.</span></div>
              <div className="docs-row"><code>OS keychain</code><span>Credential storage when available, with fallback handling.</span></div>
            </div>
          </Section>

          <Section id="extensibility" eyebrow="Extensibility" title="Shape the agent without forking it.">
            <div className="docs-grid">
              {[
                ["MCP servers", "~/.codethon/mcp.json stdio servers; tools appear as mcp_<server>_<tool> with allow/ask/deny permissions."],
                ["ct acp", "Agent Client Protocol over stdio for editors: sessions, streamed tool updates, permission prompts, image blocks."],
                ["Agent presets", ".codethon/agents/*.md (or ~/.codethon/agents): description, model, permission, readonly, maxIterations, hidden; the body is the system prompt. Built-ins: build, plan."],
                ["Slash commands", ".codethon/commands/*.md prompt templates with $ARGUMENTS/$1..$9; optional agent/model frontmatter."],
                ["Skills", ".codethon/skills/<name>/SKILL.md instruction bundles invoked as /<name> <rest>."],
                ["Saved approvals", "Answer \"always\" to persist an allow rule; manage with ct approvals / ct approvals revoke <id>."],
                ["Custom endpoints", "Store a baseURL or set CODETHON_BASE_URL / <PROVIDER>_BASE_URL for OpenAI-compatible APIs."],
              ].map(([name, detail]) => (
                <div key={name} className="docs-row">
                  <code>{name}</code>
                  <span>{detail}</span>
                </div>
              ))}
            </div>
          </Section>

          <Section id="distribution" eyebrow="Distribution" title="npm first, standalone binaries when signed.">
            <p>
              The npm package is the primary channel: <code>npm install -g codethon-cli</code>.
              A standalone binary channel (a single <code>ct</code> executable, no Node.js
              required) ships Windows, Linux, and macOS builds from the same commit with
              <code>SHA256SUMS</code>, plus checksum-verifying installers
              (<code>scripts/install.sh</code>, <code>scripts/install.ps1</code>).
            </p>
            <div className="docs-grid">
              <div className="docs-row"><code>npm</code><span>Primary channel: codethon-cli, Node.js 20+.</span></div>
              <div className="docs-row"><code>ct-windows-x64.exe</code><span>Standalone SEA binary (Windows).</span></div>
              <div className="docs-row"><code>ct-linux-x64</code><span>Standalone SEA binary (Linux).</span></div>
              <div className="docs-row"><code>ct-darwin-arm64</code><span>Standalone SEA binary (macOS).</span></div>
              <div className="docs-row"><code>SHA256SUMS</code><span>Checksums verified by the installers and CI.</span></div>
            </div>
            <p className="mt-3">
              Binaries attach to a release only once code signing is enabled
              (Windows OV certificate, macOS Developer ID + notarization). Until then the
              installers say so clearly and npm remains the supported path.
            </p>
          </Section>

          <Section id="publishing" eyebrow="Publishing" title="Release checks before npm publish.">
            <p>
              Before publishing a major version, run the same checks used for this
              release path.
            </p>
            <pre><code>{`npm run typecheck
npm test
npm run build
cd apps/cli && npm pack --dry-run
npm publish --access public`}</code></pre>
            <div className="grid gap-3 sm:grid-cols-2">
              {[
                [PackageCheck, "Package has a valid global binary."],
                [Check, "Clean-home setup path is verified."],
                [Workflow, "Slash-command discovery is working."],
                [Code2, "Built bundle is smoke-tested."],
              ].map(([Icon, text]) => {
                const IconComponent = Icon as typeof Check;
                return (
                  <div key={text as string} className="check-row">
                    <IconComponent className="h-4 w-4 text-[#dfff72]" />
                    <span>{text as string}</span>
                  </div>
                );
              })}
            </div>
          </Section>
        </div>
      </div>
    </main>
  );
}

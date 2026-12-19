/**
 * Tool catalog (ADR 0007 slice 3): the static {name, description,
 * parameters} definitions the model sees. Pure data -- handlers and
 * execution live in tools.ts.
 */

export interface ToolDef {
  name: string;
  description: string;
  parameters: Record<string, any>;
}

export const TOOL_DEFINITIONS: ToolDef[] = [
  {
    name: 'read_file',
    description:
      'Read a file from the project. Returns content with line numbers. Image files (png/jpg/gif/webp, ≤5MB) attach as vision parts for image-capable models; PDFs and binaries are refused explicitly.',
    parameters: {
      path: { type: 'string', description: 'Relative path from project root' },
      maxLines: { type: 'number', description: 'Max lines to read (default: 200)' },
    },
  },
  {
    name: 'write_file',
    description: 'Write content to a file. Creates directories if needed. OVERWRITES existing files.',
    parameters: {
      path: { type: 'string', description: 'Relative path from project root' },
      content: { type: 'string', description: 'Full file content to write' },
    },
  },
  {
    name: 'search_files',
    description: 'Search for files by glob pattern (e.g. "src/**/*.ts", "**/config.*").',
    parameters: {
      pattern: { type: 'string', description: 'Glob pattern to match' },
      maxResults: { type: 'number', description: 'Max results (default: 30)' },
    },
  },
  {
    name: 'grep_search',
    description: 'Search file contents for a regex pattern. Returns matching lines with file:line.',
    parameters: {
      pattern: { type: 'string', description: 'Regex pattern to search for' },
      include: { type: 'string', description: 'File glob filter (e.g. "*.ts", "*.json")' },
      maxResults: { type: 'number', description: 'Max matches (default: 30)' },
    },
  },
  {
    name: 'list_directory',
    description: 'List files and directories in a path. Shows structure up to 2 levels deep.',
    parameters: {
      path: { type: 'string', description: 'Relative path from project root' },
      depth: { type: 'number', description: 'How deep to traverse (1-3, default: 2)' },
    },
  },
  {
    name: 'web_search',
    description: 'Search the web for documentation, examples, or solutions. No API key needed — uses DuckDuckGo/Bing.',
    parameters: {
      query: { type: 'string', description: 'Search query' },
    },
  },
  {
    name: 'crawl_url',
    description:
      'Fetch and extract the full content of a webpage. Returns title, headings, paragraphs, links. Use this to read documentation or analyze websites.',
    parameters: {
      url: { type: 'string', description: 'Full URL to crawl (e.g. https://example.com/page)' },
    },
  },
  {
    name: 'run_command',
    description:
      'Execute a shell command in the project root (or workdir). Allowed: npm, npx, node, git, pnpm, yarn, next, vite, tsc, eslint. With background:true it returns immediately with {background:true, commandId, status:"running"}; poll output or cancel with command_status.',
    parameters: {
      command: { type: 'string', description: 'Shell command to execute' },
      timeout: {
        type: 'number',
        description: 'Timeout in ms (default: 30000 foreground; background has no timeout unless set)',
      },
      workdir: {
        type: 'string',
        description: 'Project-relative working directory (must stay inside the project root)',
      },
      background: {
        type: 'boolean',
        description: 'Run detached and return immediately with a commandId; poll/cancel via command_status',
      },
    },
  },
  {
    name: 'command_status',
    description:
      'Report a background command by commandId: {commandId, command, status: running|completed|failed, exitCode, stdoutTail, stderrTail}. Omit commandId to list all background commands in this executor. Pass cancel:true with a commandId to kill it.',
    parameters: {
      commandId: { type: 'string', description: 'commandId from a run_command {background:true} result' },
      cancel: { type: 'boolean', description: 'Kill the named background command' },
    },
  },
  {
    name: 'edit_file',
    description:
      'Replace one exact unique string in an existing file. Fails if the string is not found or occurs more than once.',
    parameters: {
      path: { type: 'string', description: 'Relative path from project root' },
      oldString: { type: 'string', description: 'Exact existing text to replace (must occur exactly once)' },
      newString: { type: 'string', description: 'Replacement text' },
    },
  },
  {
    name: 'todo_write',
    description: 'Replace the session todo list. Items: {content, status: pending|in_progress|completed}.',
    parameters: {
      todos: { type: 'array', description: 'Array of {content: string, status?: string}' },
    },
  },
  {
    name: 'todo_read',
    description: 'Read the current session todo list.',
    parameters: {},
  },
  {
    name: 'ask_user',
    description: 'Ask the user a question and wait for their answer. Interactive terminals only.',
    parameters: {
      question: { type: 'string', description: 'The question to ask the user' },
    },
  },
  {
    name: 'question',
    description:
      'Ask the user one or more structured questions with labeled options (single or multiple-select; free-form answer always available on single-select). Returns JSON {success, answers:[{header, question, selected[], custom?}]}. Interactive terminals only.',
    parameters: {
      questions: {
        type: 'array',
        description: 'Array of {header, question, options:[{label, description?}], multiple?}',
      },
    },
  },
  {
    name: 'task',
    description:
      'Delegate a bounded sub-goal to an isolated subagent run (own session + iteration budget). Returns structured JSON evidence {success, summary, artifacts, checks, iterations, usage, sessionId}. Nested task calls are not allowed.',
    parameters: {
      prompt: { type: 'string', description: 'The sub-goal for the subagent run' },
      workdir: {
        type: 'string',
        description: 'Optional registered git worktree path (from worktree_create) to root the subagent in',
      },
      title: { type: 'string', description: 'Optional short title for the subagent session' },
      maxIterations: { type: 'number', description: 'Child iteration budget (default 12, max 20)' },
      agent: {
        type: 'string',
        description:
          'Optional markdown agent preset name (.codethon/agents/*.md) supplying system prompt, model, budget, and permission posture',
      },
      background: {
        type: 'boolean',
        description:
          'Run in the background: return immediately with {background:true, sessionId, status:"running"} instead of blocking; poll/cancel with task_status',
      },
      name: {
        type: 'string',
        description:
          'Supervisor agent name (#219): registers with the orchestrator (returns {orchestrated:true, name, status}) instead of running inline; list via task_status',
      },
      dependsOn: {
        type: 'array',
        description: 'Supervisor dependencies (#219): agent names that must settle before this one starts',
      },
    },
  },
  {
    name: 'task_status',
    description:
      'Report a background subagent by sessionId: {sessionId, status: running|completed|failed, evidence when done}. Omit sessionId to list all background subagents. Pass cancel:true with a sessionId to abort that child (without a sessionId, cancels all running).',
    parameters: {
      sessionId: { type: 'string', description: 'Background subagent sessionId from a task {background:true} result' },
      agent: {
        type: 'string',
        description: 'Supervisor agent name (from task {name}): report it, or cancel it with cancel:true',
      },
      cancel: {
        type: 'boolean',
        description: 'Abort the named child/agent (or all running children when sessionId is omitted)',
      },
    },
  },
  {
    name: 'diagnostics',
    description:
      'Run config-defined diagnostic checks (layered codethon.jsonc diagnostics.checks, policy-gated argv; default: project tsc --noEmit when a tsconfig + local TypeScript exist) and return structured issues as JSON {configured, checksRun, issues[{file,line,column,severity,message,source}], notes}. Optionally pass path to only run checks matching that file. When not configured, configured:false with guidance in notes (not an error).',
    parameters: {
      path: { type: 'string', description: 'Optional project-relative file to scope checks to' },
    },
  },
  {
    name: 'execute',
    description:
      'Evaluate JavaScript in a restricted sandbox: only `fetch` (HTTP) and `tools` (structured tool calls, e.g. diagnostics) are available. No filesystem, imports, or timers. Returns structured JSON.',
    parameters: {
      code: { type: 'string', description: 'JavaScript expression to evaluate' },
    },
  },
  {
    name: 'agent_message',
    description:
      'Send a message to a supervisor agent by name (#219/#220). Running agents receive it at their next step; pending agents queue it. Returns {ok, delivered}.',
    parameters: {
      name: { type: 'string', description: 'Supervisor agent name' },
      message: { type: 'string', description: 'Message text' },
    },
  },
  {
    name: 'blackboard_write',
    description: 'Write a shared note for this run’s agents (orchestration blackboard).',
    parameters: {
      key: { type: 'string', description: 'Note key' },
      value: { type: 'string', description: 'Note value' },
    },
  },
  {
    name: 'blackboard_read',
    description: 'Read a shared blackboard note by key, or list every note when key is omitted.',
    parameters: {
      key: { type: 'string', description: 'Optional note key' },
    },
  },
  {
    name: 'patch',
    description:
      'Apply a multi-file patch atomically: *** Begin Patch with Add File (+lines), Update File (@@ hunks of context/-removed/+added lines; old text must match exactly once per hunk), and Delete File sections. Every file validates before any write — a bad hunk changes nothing.',
    parameters: {
      patchText: { type: 'string', description: 'Full patch text including *** Begin Patch / *** End Patch markers' },
    },
  },
  {
    name: 'worktree_create',
    description:
      'Create a git worktree for this project on a new branch (or attach an existing branch) at a sibling path <project>-<name>. With from, the new branch starts at that ref (branch/tag/commit; refused when the branch already exists). Returns JSON {success, name, path, branch, from?}.',
    parameters: {
      name: { type: 'string', description: 'Worktree/branch name (letters, digits, ._-; no path separators)' },
      from: {
        type: 'string',
        description: 'Optional base ref (branch/tag/commit) for the new branch; default: current HEAD',
      },
    },
  },
  {
    name: 'worktree_list',
    description: 'List git worktrees of this project as JSON {success, worktrees:[{path, head, branch}]}.',
    parameters: {},
  },
  {
    name: 'worktree_remove',
    description:
      'Remove a git worktree by name (or path). Refuses dirty worktrees unless force:true, and refuses the main worktree. The branch itself is kept.',
    parameters: {
      name: { type: 'string', description: 'Worktree name as passed to worktree_create' },
      path: { type: 'string', description: 'Explicit worktree path (alternative to name)' },
      force: { type: 'boolean', description: 'Remove even when the worktree has modifications (default false)' },
    },
  },
];

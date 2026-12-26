export type CommandCategoryName = 'Start' | 'Configure' | 'Plan' | 'Build' | 'Inspect' | 'Ship' | 'Operate';

export interface CommandEntry {
  name: string;
  usage: string;
  slash: string;
  description: string;
  category: CommandCategoryName;
  requiresAI?: boolean;
  requiresArg?: boolean;
  aliases?: string[];
  replOnly?: boolean;
  cliOnly?: boolean;
}

export interface CommandCategory {
  name: CommandCategoryName;
  title: string;
  description: string;
  entries: CommandEntry[];
}

export const COMMAND_CATEGORIES: CommandCategory[] = [
  {
    name: 'Start',
    title: 'Start',
    description: 'Get a workspace ready and choose what CodeThon should do next.',
    entries: [
      {
        name: 'init',
        usage: 'init',
        slash: '/init',
        description: 'Create or register a project workspace.',
        category: 'Start',
      },
      {
        name: 'status',
        usage: 'status',
        slash: '/status',
        description: 'Show project, model, health, and next actions.',
        category: 'Start',
      },
      {
        name: 'doctor',
        usage: 'doctor',
        slash: '/doctor',
        description: 'Check Node, Git, config, auth, network, and local health.',
        category: 'Start',
      },
      {
        name: 'mini',
        usage: 'mini',
        slash: '/mini',
        description: 'Open the minimal scrollback REPL interface.',
        category: 'Start',
        cliOnly: true,
      },
    ],
  },
  {
    name: 'Configure',
    title: 'Configure',
    description: 'Control authentication, providers, models, and setup state.',
    entries: [
      {
        name: 'auth',
        usage: 'auth add',
        slash: '/auth add',
        description: 'Add and validate provider credentials.',
        category: 'Configure',
      },
      {
        name: 'auth',
        usage: 'auth list',
        slash: '/auth list',
        description: 'List configured providers and active defaults.',
        category: 'Configure',
      },
      {
        name: 'auth',
        usage: 'auth test [provider]',
        slash: '/auth test [provider]',
        description: 'Test provider credentials and reachability.',
        category: 'Configure',
      },
      {
        name: 'auth',
        usage: 'auth switch',
        slash: '/auth switch',
        description: 'Switch active provider and model.',
        category: 'Configure',
      },
      {
        name: 'auth',
        usage: 'auth remove [provider]',
        slash: '/auth remove',
        description: 'Remove a stored provider credential.',
        category: 'Configure',
      },
      {
        name: 'auth',
        usage: 'auth logout',
        slash: '/auth logout',
        description: 'Remove all credentials and reset auth state.',
        category: 'Configure',
      },
      {
        name: 'model',
        usage: 'model',
        slash: '/model',
        description: 'Browse models and change the active model.',
        category: 'Configure',
      },
      {
        name: 'models',
        usage: 'models [provider] [--all]',
        slash: '/models',
        description: 'List available models across providers in provider/model format.',
        category: 'Configure',
        cliOnly: true,
      },
      {
        name: 'onboard',
        usage: 'onboard',
        slash: '/onboard',
        description: 'Run the guided first-run setup again.',
        category: 'Configure',
      },
    ],
  },
  {
    name: 'Plan',
    title: 'Plan',
    description: 'Turn ideas and existing code into a concrete implementation path.',
    entries: [
      {
        name: 'plan',
        usage: 'plan [goal]',
        slash: '/plan [goal]',
        description: 'Generate roadmap and architecture together.',
        category: 'Plan',
        requiresAI: true,
      },
      {
        name: 'roadmap',
        usage: 'roadmap',
        slash: '/roadmap',
        description: 'Generate project phases, milestones, and priorities.',
        category: 'Plan',
        requiresAI: true,
      },
      {
        name: 'architect',
        usage: 'architect',
        slash: '/architect',
        description: 'Design architecture, data flow, and technical choices.',
        category: 'Plan',
        requiresAI: true,
      },
      {
        name: 'analyze',
        usage: 'analyze [dir]',
        slash: '/analyze [dir]',
        description: 'Analyze a codebase and surface issues or missing pieces.',
        category: 'Plan',
        requiresAI: true,
      },
    ],
  },
  {
    name: 'Build',
    title: 'Build',
    description: 'Make changes, run tools, test, debug, and recover.',
    entries: [
      {
        name: 'execute',
        usage: 'execute <goal>',
        slash: '/execute <goal>',
        description: 'Run the autonomous agent loop on a goal with live trace, checkpoints, and receipt.',
        category: 'Build',
        requiresAI: true,
        requiresArg: true,
        aliases: ['auto'],
      },
      {
        name: 'build',
        usage: 'build [goal]',
        slash: '/build [goal]',
        description: 'Generate and apply code with build-error repair.',
        category: 'Build',
        requiresAI: true,
      },
      {
        name: 'debug',
        usage: 'debug',
        slash: '/debug',
        description: 'Collect errors and ask the AI for targeted fixes.',
        category: 'Build',
        requiresAI: true,
      },
      {
        name: 'autofix',
        usage: 'autofix',
        slash: '/autofix',
        description: 'Run build checks and apply focused fixes.',
        category: 'Build',
        requiresAI: true,
      },
      {
        name: 'run',
        usage: 'run <goal> [--stream]',
        slash: '/run <goal>',
        description: 'Run a goal via the server (non-interactive, for scripts and CI).',
        category: 'Build',
        requiresAI: true,
        requiresArg: true,
        cliOnly: true,
      },
      {
        name: 'shell',
        usage: 'shell <cmd...>',
        slash: '/shell <cmd>',
        description: 'Run a shell command through CodeThon policy gates.',
        category: 'Build',
        cliOnly: true,
      },
      {
        name: 'run',
        usage: 'run <cmd>',
        slash: '/run <cmd>',
        description: 'Run a shell command through CodeThon policy gates.',
        category: 'Build',
        replOnly: true,
      },
      {
        name: 'scaffold',
        usage: 'scaffold [dir]',
        slash: '/scaffold [dir]',
        description: 'Create a starter app from a template.',
        category: 'Build',
      },
    ],
  },
  {
    name: 'Inspect',
    title: 'Inspect',
    description: 'Understand project state, files, diffs, tests, and performance.',
    entries: [
      {
        name: 'review',
        usage: 'review',
        slash: '/review',
        description: 'Review current git changes.',
        category: 'Inspect',
      },
      {
        name: 'diff',
        usage: 'diff',
        slash: '/diff',
        description: 'Show the full git diff for current changes.',
        category: 'Inspect',
      },
      {
        name: 'explain',
        usage: 'explain <file>',
        slash: '/explain <file>',
        description: 'Explain a file and its role in the project.',
        category: 'Inspect',
        requiresAI: true,
        requiresArg: true,
      },
      {
        name: 'summarize',
        usage: 'summarize',
        slash: '/summarize',
        description: 'Summarize project health, blockers, and priorities.',
        category: 'Inspect',
        requiresAI: true,
      },
      {
        name: 'profile',
        usage: 'profile',
        slash: '/profile',
        description: 'Find performance issues and code smells.',
        category: 'Inspect',
      },
      {
        name: 'memory',
        usage: 'memory [query]',
        slash: '/memory [query]',
        description: 'Explore persistent project memory.',
        category: 'Inspect',
      },
      {
        name: 'analytics',
        usage: 'analytics',
        slash: '/analytics',
        description: 'Show execution reliability and productivity metrics.',
        category: 'Inspect',
      },
      {
        name: 'graph',
        usage: 'graph [dir]',
        slash: '/graph [dir]',
        description: 'Visualize repository architecture and dependencies.',
        category: 'Inspect',
      },
      {
        name: 'git',
        usage: 'git',
        slash: '/git',
        description: 'Git status, diff, branch, review, and PR helpers.',
        category: 'Inspect',
      },
      {
        name: 'test',
        usage: 'test',
        slash: '/test',
        description: 'Generate tests, inspect coverage, and run test workflows.',
        category: 'Inspect',
      },
      {
        name: 'sessions',
        usage: 'sessions [export <id> [--format md|json] [--out <file>] | --prune]',
        slash: '/sessions',
        description: 'List persisted sessions, prune expired ones, or export a transcript.',
        category: 'Inspect',
      },
      {
        name: 'approvals',
        usage: 'approvals [list | revoke <rule-id>]',
        slash: '/approvals',
        description: 'List or revoke saved approval rules for this project.',
        category: 'Inspect',
      },
      {
        name: 'inspect',
        usage: 'inspect [runId]',
        slash: '/inspect [runId]',
        description: 'Inspect a persisted execution journal.',
        category: 'Inspect',
      },
      {
        name: 'replay',
        usage: 'replay [runId]',
        slash: '/replay [runId]',
        description: 'Replay an execution event timeline.',
        category: 'Inspect',
      },
    ],
  },
  {
    name: 'Ship',
    title: 'Ship',
    description: 'Prepare documentation, deployment, launch, and product positioning.',
    entries: [
      {
        name: 'deploy',
        usage: 'deploy',
        slash: '/deploy',
        description: 'Prepare deployment guidance and history.',
        category: 'Ship',
        requiresAI: true,
      },
      {
        name: 'readme',
        usage: 'readme',
        slash: '/readme',
        description: 'Generate or refresh README.md.',
        category: 'Ship',
        requiresAI: true,
      },
      {
        name: 'launch',
        usage: 'launch',
        slash: '/launch',
        description: 'Create demo script, social posts, and submission copy.',
        category: 'Ship',
        requiresAI: true,
      },
      {
        name: 'startup',
        usage: 'startup',
        slash: '/startup',
        description: 'Analyze business potential and go-to-market direction.',
        category: 'Ship',
        requiresAI: true,
      },
    ],
  },
  {
    name: 'Operate',
    title: 'Operate',
    description: 'Control the session, recovery points, and learning loop.',
    entries: [
      {
        name: 'checkpoint',
        usage: 'checkpoint',
        slash: '/checkpoint',
        description: 'Save, list, and restore recovery points.',
        category: 'Operate',
      },
      {
        name: 'undo',
        usage: 'undo',
        slash: '/undo',
        description: 'Undo the last snapshot-attributed agent iteration.',
        category: 'Operate',
      },
      {
        name: 'redo',
        usage: 'redo',
        slash: '/redo',
        description: 'Redo the last undone iteration (cancels the staging).',
        category: 'Operate',
      },
      {
        name: 'recover',
        usage: 'recover',
        slash: '/recover',
        description: 'Rebuild project context from files and config.',
        category: 'Operate',
        requiresAI: true,
      },
      {
        name: 'emergency',
        usage: 'emergency',
        slash: '/emergency',
        description: 'Last-minute recovery for broken project state.',
        category: 'Operate',
      },
      {
        name: 'learn',
        usage: 'learn',
        slash: '/learn',
        description: 'Ask a concept question and get a guided tutorial.',
        category: 'Operate',
        requiresAI: true,
      },
      {
        name: 'help',
        usage: 'help',
        slash: '/help',
        description: 'Open the full command guide.',
        category: 'Operate',
        aliases: ['commands', '?'],
      },
      { name: 'clear', usage: 'clear', slash: '/clear', description: 'Clear the terminal.', category: 'Operate' },
      {
        name: 'acp',
        usage: 'acp',
        slash: '/acp',
        description: 'Run as an Agent Client Protocol agent over stdio (for editor clients).',
        category: 'Operate',
      },
      {
        name: 'serve',
        usage: 'serve',
        slash: '/serve',
        description: 'Start the local HTTP API server (SSE execute stream, agent + blackboard endpoints).',
        category: 'Operate',
      },
      {
        name: 'service',
        usage: 'service [start|stop|status|set disabled <true|false>]',
        slash: '/service',
        description: 'Manage the background HTTP server lifecycle.',
        category: 'Operate',
        cliOnly: true,
      },
      {
        name: 'completion',
        usage: 'completion <shell>',
        slash: '/completion',
        description: 'Print shell completion scripts (bash, zsh, powershell).',
        category: 'Operate',
      },
      {
        name: 'mcp',
        usage: 'mcp [list|test|add|remove] [name]',
        slash: '/mcp',
        description: 'List, probe, add, or remove MCP servers (~/.codethon/mcp.json).',
        category: 'Operate',
      },
      {
        name: 'worktree',
        usage: 'worktree [list|create|remove] [name]',
        slash: '/worktree',
        description: 'Manage git worktrees (parallel agents, isolated experiments).',
        category: 'Operate',
      },
      {
        name: 'agent',
        usage: 'agent',
        slash: '/agent',
        description: 'Show or switch the active agent (build/plan/presets; Tab on empty input cycles).',
        category: 'Operate',
        replOnly: true,
      },
      {
        name: 'exit',
        usage: 'exit',
        slash: '/exit',
        description: 'Exit the interactive session.',
        category: 'Operate',
        aliases: ['quit'],
        replOnly: true,
      },
    ],
  },
];

export const COMMAND_ENTRIES: CommandEntry[] = COMMAND_CATEGORIES.flatMap((category) => category.entries);
export const CLI_COMMAND_ENTRIES: CommandEntry[] = COMMAND_ENTRIES.filter((entry) => !entry.replOnly);

// Dedupe by name+usage (not name alone) so auth subcommands (add/list/test/
// switch/remove/logout, all named `auth`) each stay visible in help/suggestions.
export const UNIQUE_COMMANDS: CommandEntry[] = Array.from(
  COMMAND_ENTRIES.reduce((map, entry) => {
    const key = `${entry.name}:${entry.usage}`;
    if (!map.has(key)) map.set(key, entry);
    return map;
  }, new Map<string, CommandEntry>()).values(),
);

export const AI_COMMAND_NAMES = new Set(
  UNIQUE_COMMANDS.filter((entry) => entry.requiresAI && !entry.cliOnly).map((entry) => entry.name),
);

export function getCommandByName(name: string): CommandEntry | undefined {
  const normalized = name.replace(/^\//, '').toLowerCase();
  const matches = (entry: CommandEntry) =>
    entry.name === normalized || entry.aliases?.some((alias) => alias.toLowerCase() === normalized);
  // Prefer the REPL-visible entry when a name exists in both scopes (run).
  return UNIQUE_COMMANDS.find((entry) => !entry.cliOnly && matches(entry)) ?? UNIQUE_COMMANDS.find(matches);
}

export function findCommandSuggestions(query: string): CommandEntry[] {
  return findScopedCommandSuggestions(query, 'repl');
}

/**
 * Submit-time suggestions (#318): the REPL shows suggestions and skips
 * the AI call when this returns anything. Slash input is an explicit
 * command intent, so it keeps the fuzzy matcher; bare words only match
 * as a prefix - otherwise plain English like "hi" (a substring of
 * "architect") would never reach the model.
 */
export function findSubmitSuggestions(query: string): CommandEntry[] {
  const trimmed = query.trim();
  const normalized = trimmed.replace(/^\//, '').toLowerCase();
  if (!normalized) return [];
  const matches = findCommandSuggestions(trimmed);
  if (trimmed.startsWith('/')) return matches;
  return matches.filter(
    (entry) =>
      entry.name.startsWith(normalized) || entry.aliases?.some((alias) => alias.toLowerCase().startsWith(normalized)),
  );
}

export function findScopedCommandSuggestions(query: string, scope: 'all' | 'cli' | 'repl' = 'all'): CommandEntry[] {
  const normalized = query.trim().replace(/^\//, '').toLowerCase();
  const source =
    scope === 'cli'
      ? UNIQUE_COMMANDS.filter((entry) => !entry.replOnly)
      : scope === 'repl'
        ? UNIQUE_COMMANDS.filter((entry) => !entry.cliOnly)
        : UNIQUE_COMMANDS;
  if (!normalized) return source;

  const prefixMatches = source.filter(
    (entry) => entry.name.startsWith(normalized) || entry.aliases?.some((alias) => alias.startsWith(normalized)),
  );
  if (prefixMatches.length > 0) return prefixMatches;

  // Typo tolerance with a bound: short input allows one edit, longer
  // input a third of its length (min 2). Scattered-letter subsequences
  // are deliberately NOT matches -- "bogus" should not suggest "onboard".
  const limit = normalized.length <= 4 ? 1 : Math.max(2, Math.floor(normalized.length / 3));
  return source
    .map((entry) => ({ entry, rank: matchRank(normalized, entry.name, limit) }))
    .filter((item): item is { entry: CommandEntry; rank: number } => item.rank !== null)
    .sort((a, b) => a.rank - b.rank)
    .map((item) => item.entry);
}

/** Lower is better: exact prefix, then substring, then bounded edit distance. */
function matchRank(input: string, target: string, limit: number): number | null {
  if (target.startsWith(input)) return 0;
  if (target.includes(input)) return 1;
  const distance = editDistance(input, target);
  return distance <= limit ? 2 + distance : null;
}

/** Levenshtein distance (two-row DP; inputs are command names, so tiny). */
function editDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      current[j] = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost);
    }
    previous = current;
  }
  return previous[b.length];
}

export function formatSlashUsage(entry: CommandEntry): string {
  return entry.slash;
}

export function formatCliUsage(entry: CommandEntry): string {
  return `ct ${entry.usage}`;
}

const VALUE_FLAGS = new Set(['-o', '--output', '-t', '--template', '--stack', '--feature', '--resume', '--fork']);

/** Positional (non-flag) arguments from a user argv slice, skipping flags and their values. */
export function positionalArgs(args: string[]): string[] {
  const out: string[] = [];
  let skipNext = false;
  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg === '--') break;
    if (VALUE_FLAGS.has(arg)) {
      skipNext = true;
      continue;
    }
    if (arg.startsWith('-')) continue;
    out.push(arg);
  }
  return out;
}

export function firstPositionalArg(args: string[]): string | undefined {
  return positionalArgs(args)[0];
}

/** True when any of the named flags is present (long form, `=` form, or short cluster like `-an`). */
export function hasCliFlag(args: string[], ...names: string[]): boolean {
  return args.some((arg) =>
    names.some((name) => {
      if (name.startsWith('--')) return arg === name || arg.startsWith(`${name}=`);
      return arg.startsWith('-') && !arg.startsWith('--') && arg.slice(1).includes(name.slice(1));
    }),
  );
}

/** `ct <command>` label for menus/gates, correctly skipping option values (`--output json git status` → `ct git status`). */
export function commandLabelFromArgv(args: string[]): string {
  const [first, second] = positionalArgs(args);
  if (!first) return 'ct';
  if (['auth', 'git', 'test', 'checkpoint'].includes(first.toLowerCase()) && second) {
    return `ct ${first} ${second}`;
  }
  return `ct ${first}`;
}

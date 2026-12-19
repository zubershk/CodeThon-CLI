#!/usr/bin/env node

import { Command } from 'commander';
import dotenv from 'dotenv';
import chalk from 'chalk';

import { lazy } from './utils/lazy';

type CommandsModule = typeof import('./commands');

// Lazy command loading (startup performance): the command graph and its
// heavy dependencies (AI SDK, inquirer, ...) are only imported when a
// command actually runs, so --version/--help/startup stay cheap.
const loadCommands = lazy(() => import('./commands'));
const lazyCommands = new Proxy({} as CommandsModule, {
  get:
    (_target, prop: string) =>
    (...args: unknown[]) =>
      loadCommands().then((mod) => (mod as unknown as Record<string, (...a: unknown[]) => unknown>)[prop](...args)),
});
const {
  initCommand,
  modelCommand,
  planCommand,
  roadmapCommand,
  architectCommand,
  scaffoldCommand,
  debugCommand,
  emergencyCommand,
  deployCommand,
  readmeCommand,
  launchCommand,
  startupCommand,
  learnCommand,
  statusCommand,
  reviewCommand,
  clearCommand,
  completionCommand,
  mcpCommand,
  worktreeCommand,
  diffCommand,
  analyticsCommand,
  analyzeCommand,
  buildCommand,
  autofixCommand,
  runCommand,
  executeCommand,
  doctorCommand,
  explainCommand,
  summarizeCommand,
  recoverCommand,
  gitCommandWithFlags,
  testGenCommandWithFlags,
  checkpointCommandWithFlags,
  undoCommandWithFlags,
  redoCommandWithFlags,
  profileCommand,
  sessionsCliCommand,
  approvalsCommand,
  inspectCommand,
  replayCommand,
  graphCommand,
  memoryCommand,
  onboardCommand,
  authAddCommand,
  authListCommand,
  authTestCommand,
  authSwitchCommand,
  authRemoveCommand,
  authLogoutCommand,
} = lazyCommands;
import { logger } from './utils';
import { GracefulShutdown } from './features/recovery';
import { hasPrintFlag, parseOutputFlag, withHumanOutputToStderr } from './utils/output-mode';
import { resolveDisplayMode } from './ui/display-mode';
import { applyConfiguredTheme } from './ui/theme';

import fs from 'fs';
import path from 'path';
import { CODETHON_VERSION } from './utils/version';

// Lazy prompt/config loading (startup performance): inquirer (via prompt)
// and conf (via config) cost hundreds of ms to initialize; --version,
// --help and startup must not pay for them. Only real command runs do.
const loadPrompt = (): Promise<typeof import('./utils/prompt')> => import('./utils/prompt');
const loadConfig = (): Promise<typeof import('./utils/config')> => import('./utils/config');
function loadDotenv(startDir: string): void {
  const candidate = path.join(startDir, '.env');
  if (fs.existsSync(candidate)) {
    dotenv.config({ path: path.resolve(candidate), override: true });
  }
  const localCandidate = path.join(startDir, '.env.local');
  if (fs.existsSync(localCandidate)) {
    dotenv.config({ path: path.resolve(localCandidate), override: true });
  }
}
loadDotenv(process.cwd());
// Theme palette (#163): layered-config `theme` key, with CODETHON_THEME
// winning on read. Applied once here so every surface (splash, REPL,
// presenter, logger) renders the same palette. Warnings go to stderr.
applyConfiguredTheme({ cwd: process.cwd() });
// --debug gates the logger's debug level (and announces itself on
// stderr so stdout contracts — json/print — are unaffected, #109).
if (process.argv.includes('--debug')) process.env.CODETHON_DEBUG = '1';

// Auto-detect repo root and restore session context
import { printActionHints, printHero } from './utils/experience';
import {
  commandLabelFromArgv,
  findScopedCommandSuggestions,
  firstPositionalArg,
  formatCliUsage,
  hasCliFlag,
} from './utils/command-registry';
let legacyMigrationRan = false;
/** One-time (idempotent) legacy-store migration (#72), deferred off startup. */
async function migrateLegacyOnce(): Promise<void> {
  if (legacyMigrationRan) return;
  legacyMigrationRan = true;
  try {
    const { getRepoRoot } = await loadConfig();
    const repoRoot = getRepoRoot();
    if (!repoRoot) return;
    const { migrateLegacyStores } = await import('./sessions/legacy-migration');
    const report = migrateLegacyStores({ projectKey: repoRoot });
    if (report.recordsAppended > 0 || report.quarantined.length > 0) {
      console.error(
        `[codethon] migrated ${report.recordsAppended} legacy record(s) into the session store${report.quarantined.length ? ` (${report.quarantined.length} quarantined)` : ''}`,
      );
    }
  } catch (err) {
    console.error(
      `[codethon] warning: legacy session migration skipped: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const shutdown = new GracefulShutdown();
shutdown.onShutdown(async () => {
  process.stdout.write('\n');
});

const program = new Command();

program
  .name('ct')
  .description('CodeThon CLI — AI-native execution orchestration for hackathons')
  .version(CODETHON_VERSION)
  .option('--debug', 'enable verbose debug diagnostics (stderr)')
  .option('-o, --output <format>', 'output format (text|json)', 'text')
  .option('-p, --print', '--print mode (execute/build): progress to stderr, final summary only to stdout')
  .option('-a, --ask', 'require approval before running commands or modifying files')
  .option('-n, --dry-run', 'show what would be done without making changes')
  .option('--tui', 'fullscreen execute renderer (opt-in; or set CODETHON_TUI=fullscreen)')
  .option('--no-tui', 'scrollback output (the default)')
  .option('--continue', 'resume the most recent REPL session')
  .option('--resume <session-id>', 'resume a REPL session by id')
  .option('--fork <session-id[@seq]>', 'fork a session (optionally at a message seq) and open the REPL on the fork');

async function ensureAiReady(
  commandName: string,
  output: string,
  isPrint = false,
): Promise<{ success: boolean; message: string } | null> {
  const check = (await loadConfig()).validateProviderConfig();
  if (check.ok) return null;

  console.log('');
  logger.warn(`${commandName} needs a configured AI provider before it can run.`);
  logger.info(check.message);
  printActionHints('Get ready', [
    { command: 'auth add', description: 'Connect a hosted provider or local model.' },
    { command: 'doctor', description: 'Verify environment, network, and secret storage.' },
    { command: 'onboard', description: 'Run the full guided setup flow.' },
  ]);

  // --print is non-interactive (#106): never prompt for setup, fail fast.
  if (!process.stdout.isTTY || !process.stdin.isTTY || output === 'json' || isPrint) {
    return { success: false, message: check.message };
  }

  const openSetup = await (
    await loadPrompt()
  ).promptConfirm({
    message: 'Open the guided setup now?',
    defaultValue: true,
  });

  if (!openSetup) {
    return { success: false, message: check.message };
  }

  const result = await onboardCommand(false);
  if (!result.success) return result;

  const recheck = (await loadConfig()).validateProviderConfig();
  if (!recheck.ok) {
    return { success: false, message: recheck.message };
  }

  return null;
}

function runHandler<T extends { success: boolean; message: string }>(
  fn: () => Promise<T>,
  options?: { requiresAI?: boolean; commandName?: string },
): void {
  const output = program.getOptionValue('output') as string;
  const isJson = output === 'json';
  // --print (#106): scanned from raw argv so the flag works before or
  // after the subcommand, like --output.
  const isPrint = hasPrintFlag(process.argv.slice(2)) && !isJson;
  const commandName = options?.commandName || currentCommandLabel();
  const startedAt = Date.now();
  const execute = async (): Promise<T> => {
    await migrateLegacyOnce();
    if (options?.requiresAI) {
      const preflight = await ensureAiReady(commandName || 'This command', output, isPrint);
      if (preflight) {
        return preflight as T;
      }
    }
    return fn();
  };
  Promise.resolve()
    .then(async () => (isJson || isPrint ? withHumanOutputToStderr(execute) : execute()))
    .then(async (result) => {
      if (isJson) {
        const error = (result as { error?: string }).error ?? (result.success ? undefined : result.message);
        console.log(JSON.stringify(error === undefined ? result : { ...result, error }, null, 2));
      }
      if (!isJson && !isPrint) {
        const durationMs = Date.now() - startedAt;
        const took = durationMs < 1000 ? `${durationMs}ms` : `${(durationMs / 1000).toFixed(1)}s`;
        logger.info(`◆ ${commandName} · ${took} · ${result.success ? 'complete' : 'failed'}`);
      }
      if (!result.success) process.exitCode = 1;
    })
    .catch((error) => {
      const message = error instanceof Error ? error.message : 'Unknown error';
      if (isJson) {
        process.stderr.write(`■ ${message}\n`);
        console.log(JSON.stringify({ success: false, error: message }, null, 2));
        process.exitCode = 1;
        return;
      }
      if (isPrint) {
        // Keep stdout clean even on failure (#106).
        process.stderr.write(`■ ${message}\n`);
        process.exitCode = 1;
        return;
      }
      if ((error as Error | undefined)?.name === 'PromptCancelledError') {
        logger.warn('Cancelled.');
        process.exitCode = 1;
        return;
      }
      logger.error(`Error: ${message}`);
      process.exitCode = 1;
    });
}

function currentCommandLabel(): string {
  return commandLabelFromArgv(process.argv.slice(2));
}

/** Read a `--flag value` / `--flag=value` pair from raw argv (pre-Commander paths). */
function takeFlagValue(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === name) return args[i + 1];
    if (arg.startsWith(`${name}=`)) return arg.slice(name.length + 1);
  }
  return undefined;
}

program
  .command('init')
  .description('Initialize a new CodeThon project')
  .action(() => runHandler(() => initCommand()));

program
  .command('model')
  .description('Switch the AI model powering CodeThon agents (ct model sync refreshes the external catalog)')
  .argument('[action]', 'action: sync to refresh the external model catalog cache')
  .option('--force', 'with sync: fetch even when the catalog cache is fresh')
  .action((action?: string, opts?: { force?: boolean }) =>
    runHandler(() => modelCommand(action === 'sync' ? { sync: true, force: opts?.force ?? false } : {})),
  );

program
  .command('roadmap')
  .description('Generate project roadmap and milestones')
  .action(() => runHandler(() => roadmapCommand(), { requiresAI: true, commandName: 'ct roadmap' }));

program
  .command('architect')
  .description('Design architecture and stack recommendations')
  .action(() => runHandler(() => architectCommand(), { requiresAI: true, commandName: 'ct architect' }));

program
  .command('plan')
  .description('Generate combined roadmap + architecture plan')
  .argument('[goal...]', 'optional planning goal')
  .option('--stack <stack>', 'tech stack to plan for')
  .option('--feature <feature>', 'specific feature to plan')
  .action((goal: string[], opts?: { stack?: string; feature?: string }) => {
    const parts = [...(goal || [])];
    if (opts?.stack) parts.push('--stack', opts.stack);
    if (opts?.feature) parts.push('--feature', opts.feature);
    runHandler(() => planCommand(parts.join(' ')), { requiresAI: true, commandName: 'ct plan' });
  });

program
  .command('scaffold')
  .description('Scaffold a starter project')
  .argument('[directory]', 'target directory')
  .option('-t, --template <name>', 'template name (non-interactive)')
  .action((dir?: string, opts?: { template?: string }) =>
    runHandler(() => {
      const askMode = program.getOptionValue('ask') as boolean;
      const dryRun = program.getOptionValue('dryRun') as boolean;
      return scaffoldCommand(dir, opts?.template, { askMode, dryRun });
    }),
  );

program
  .command('debug')
  .description('Analyze errors and get fixes')
  .action(() =>
    runHandler(
      () => {
        const ask = program.getOptionValue('ask') as boolean;
        const dryRun = program.getOptionValue('dryRun') as boolean;
        return debugCommand(undefined, ask, dryRun);
      },
      { requiresAI: true, commandName: 'ct debug' },
    ),
  );

program
  .command('emergency')
  .description('Emergency recovery for last-minute crashes')
  .action(() => runHandler(() => emergencyCommand()));

program
  .command('deploy')
  .description('Get deployment guidance')
  .action(() =>
    runHandler(
      () => {
        const askMode = program.getOptionValue('ask') as boolean;
        const dryRun = program.getOptionValue('dryRun') as boolean;
        return deployCommand(askMode, dryRun);
      },
      { requiresAI: true, commandName: 'ct deploy' },
    ),
  );

program
  .command('readme')
  .description('Generate README for your project')
  .action(() =>
    runHandler(
      () => {
        const askMode = program.getOptionValue('ask') as boolean;
        const dryRun = program.getOptionValue('dryRun') as boolean;
        return readmeCommand(askMode, dryRun);
      },
      { requiresAI: true, commandName: 'ct readme' },
    ),
  );

program
  .command('launch')
  .description('Generate launch assets (posts, demo, submission)')
  .action(() => runHandler(() => launchCommand(), { requiresAI: true, commandName: 'ct launch' }));

program
  .command('startup')
  .description('Analyze startup potential and generate business strategy')
  .action(() => runHandler(() => startupCommand(), { requiresAI: true, commandName: 'ct startup' }));

program
  .command('learn')
  .description('Ask a question and get a guided tutorial')
  .action(() => runHandler(() => learnCommand(), { requiresAI: true, commandName: 'ct learn' }));

program
  .command('status')
  .description('Show current session configuration and project status')
  .action(() => runHandler(() => statusCommand()));

program
  .command('review')
  .description('Review current changes and find issues')
  .action(() => runHandler(() => reviewCommand()));

program
  .command('diff')
  .description('Show full git diff for current changes')
  .action(() => runHandler(() => diffCommand()));

program
  .command('clear')
  .description('Clear the terminal')
  .action(() =>
    runHandler(() => clearCommand().then((r: { success: boolean; message: string }) => ({ ...r, success: true }))),
  );

program
  .command('analyze')
  .description('Scan project structure, detect issues, generate summary')
  .argument('[directory]', 'target directory (default: auto-detect project)')
  .action((dir?: string) => runHandler(() => analyzeCommand(dir), { requiresAI: true, commandName: 'ct analyze' }));

program
  .command('build')
  .description('Autonomous build agent — generates code, writes files, fixes errors')
  .argument('[goal]', 'build goal (e.g. "add auth" or "fix the login page")')
  .action((goal?: string) =>
    runHandler(
      () => {
        const ask = program.getOptionValue('ask') as boolean;
        const dryRun = program.getOptionValue('dryRun') as boolean;
        return buildCommand(goal, ask, dryRun, { printMode: hasPrintFlag(process.argv.slice(2)) });
      },
      { requiresAI: true, commandName: 'ct build' },
    ),
  );

program
  .command('autofix')
  .description('Auto-detect build errors and fix them in project files')
  .action(() =>
    runHandler(
      () => {
        const ask = program.getOptionValue('ask') as boolean;
        const dryRun = program.getOptionValue('dryRun') as boolean;
        return autofixCommand(ask, dryRun);
      },
      { requiresAI: true, commandName: 'ct autofix' },
    ),
  );

program
  .command('execute')
  .description('Autonomous execution agent — loops, plans, researches, builds, fixes until goal is met')
  .argument('[goal...]', 'what to build or accomplish')
  .option('--resume [session-id]', 'resume a resumable execution session (latest when no id given)')
  .action((goal: string[], opts?: { resume?: string | boolean }) =>
    runHandler(
      () => {
        const ask = program.getOptionValue('ask') as boolean;
        const dryRun = program.getOptionValue('dryRun') as boolean;
        const tui = program.getOptionValue('tui') === true;
        const resume = opts?.resume === true ? {} : opts?.resume ? { sessionId: opts.resume } : undefined;
        return executeCommand(goal.join(' '), ask, dryRun, tui, resume, {
          printMode: hasPrintFlag(process.argv.slice(2)),
        });
      },
      { requiresAI: true, commandName: 'ct execute' },
    ),
  );

program
  .command('auto', { hidden: true })
  .description('Compatibility alias for execute')
  .argument('[goal...]', 'what to build or accomplish')
  .option('--resume [session-id]', 'resume a resumable execution session (latest when no id given)')
  .action((goal: string[], opts?: { resume?: string | boolean }) =>
    runHandler(
      () => {
        const ask = program.getOptionValue('ask') as boolean;
        const dryRun = program.getOptionValue('dryRun') as boolean;
        const tui = program.getOptionValue('tui') === true;
        const resume = opts?.resume === true ? {} : opts?.resume ? { sessionId: opts.resume } : undefined;
        return executeCommand(goal.join(' '), ask, dryRun, tui, resume, {
          printMode: hasPrintFlag(process.argv.slice(2)),
        });
      },
      { requiresAI: true, commandName: 'ct execute' },
    ),
  );

program
  .command('run')
  .description('Run a command with live terminal output')
  .argument('[cmd...]', 'command to execute')
  .action((cmd: string[]) =>
    runHandler(() => {
      const askMode = program.getOptionValue('ask') as boolean;
      const dryRun = program.getOptionValue('dryRun') as boolean;
      return runCommand(cmd, askMode, dryRun);
    }),
  );

program
  .command('doctor')
  .description('Run diagnostics — checks Node, config, auth, network, project')
  .action(() => runHandler(() => doctorCommand()));

program
  .command('serve')
  .description('Start the local HTTP API server (SSE /execute stream; JS client: createClient)')
  .option('--port <port>', 'port to listen on (default: 4319)', '4319')
  .action((opts: { port: string }) =>
    runHandler(async () => {
      const { startServer } = await import('./server');
      const port = Number.parseInt(opts.port, 10);
      const handle = await startServer(Number.isFinite(port) ? port : 4319);
      console.log(`CodeThon API listening on http://127.0.0.1:${handle.port} (Ctrl+C to stop)`);
      await new Promise<void>((resolve) => {
        const stop = () => handle.close().then(() => resolve());
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
      });
      return { success: true, message: 'server stopped' };
    }),
  );

program
  .command('mcp')
  .description('Manage MCP servers: list, test, add, remove')
  .argument('[action]', 'list | test | add | remove')
  .argument('[name]', 'server name (test/add/remove)')
  .option(
    '--env <pair>',
    'KEY=VALUE environment variable for the server (add; repeatable)',
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option('--permission <permission>', 'allow | ask | deny (add; default: ask)')
  .argument('[commandAndArgs...]', 'server command + args after -- (add)')
  .action(
    (action?: string, name?: string, commandAndArgs: string[] = [], opts?: { env: string[]; permission?: string }) =>
      runHandler(async () => {
        const result = await mcpCommand(action, name, {
          add:
            action === 'add'
              ? {
                  command: commandAndArgs[0],
                  args: commandAndArgs.slice(1),
                  envPairs: opts?.env,
                  permission: opts?.permission,
                }
              : undefined,
        });
        if (result.success) console.log(result.message);
        else process.stderr.write(`${result.message}\n`);
        return result;
      }),
  );

program
  .command('worktree')
  .description('Manage git worktrees for this project')
  .argument('[action]', 'list | create | remove')
  .argument('[name]', 'worktree/branch name')
  .option('--force', 'remove even with local modifications')
  .option('--from <ref>', 'base ref (branch/tag/commit) for the new branch (create)')
  .action((action?: string, name?: string, opts?: { force?: boolean; from?: string }) =>
    runHandler(async () => {
      const result = await worktreeCommand(action, name, { force: opts?.force, from: opts?.from });
      if (result.success) console.log(result.message);
      else process.stderr.write(`${result.message}\n`);
      return result;
    }),
  );

program
  .command('completion')
  .description('Print shell completion scripts (bash, zsh, powershell)')
  .argument('[shell]', 'bash | zsh | powershell')
  .action((shell?: string) =>
    runHandler(async () => {
      // Lazy command proxies return promises: await before reading the result.
      const result = await completionCommand(shell);
      // The script IS the output: print it raw so it can be eval'd/piped.
      if (result.success) process.stdout.write(`${result.message}\n`);
      else process.stderr.write(`${result.message}\n`);
      return result;
    }),
  );

program
  .command('explain')
  .description('Analyze and explain any file in the project')
  .argument('<file>', 'path to the file to explain')
  .action((file: string) => runHandler(() => explainCommand(file), { requiresAI: true, commandName: 'ct explain' }));

program
  .command('summarize')
  .description('Generate a structured project status summary')
  .action(() => runHandler(() => summarizeCommand(), { requiresAI: true, commandName: 'ct summarize' }));

program
  .command('recover')
  .description('Scan repo, rebuild context, restore execution awareness')
  .action(() => runHandler(() => recoverCommand(), { requiresAI: true, commandName: 'ct recover' }));

program
  .command('git')
  .description('Git integration — status, diff, commit suggestions, review, PR')
  .argument('[subcommand]', 'status|diff|suggest|review|pr|branch')
  .argument('[args...]', 'additional arguments')
  .action((subcommand?: string, extras?: string[]) =>
    runHandler(() => {
      const askMode = program.getOptionValue('ask') as boolean;
      const dryRun = program.getOptionValue('dryRun') as boolean;
      return gitCommandWithFlags([subcommand || '', ...(extras || [])], { askMode, dryRun });
    }),
  );

program
  .command('test')
  .description('Test agent — generate tests, analyze coverage, mutation testing')
  .argument('[subcommand]', 'status|generate|generate-all|coverage|mutate')
  .argument('[args...]', 'file path or directory')
  .action((subcommand?: string, extras?: string[]) =>
    runHandler(() => {
      const askMode = program.getOptionValue('ask') as boolean;
      const dryRun = program.getOptionValue('dryRun') as boolean;
      return testGenCommandWithFlags([subcommand || '', ...(extras || [])], { askMode, dryRun });
    }),
  );

program
  .command('profile')
  .description('Profile project — detect N+1 queries, memory leaks, bundle size, code smells')
  .action(() => runHandler(() => profileCommand()));

program
  .command('memory')
  .description('Explore, search, and manage persistent project memory')
  .argument('[args...]', 'search query or subcommand')
  .action((args: string[]) => runHandler(() => memoryCommand(...(args || []))));

program
  .command('analytics')
  .description('Show autonomous execution analytics and reliability metrics')
  .action(() => runHandler(() => analyticsCommand()));

program
  .command('graph')
  .description('Visualize repository architecture, routes, services, data, and dependencies')
  .argument('[directory]', 'repository directory')
  .action((dir?: string) => runHandler(() => graphCommand(dir)));

program
  .command('checkpoint')
  .description('Recovery points — save and restore project state snapshots')
  .argument('[subcommand]', 'list|save|restore')
  .argument('[args...]', 'description or restore ID')
  .action((subcommand?: string, extras?: string[]) =>
    runHandler(() => {
      const askMode = program.getOptionValue('ask') as boolean;
      const dryRun = program.getOptionValue('dryRun') as boolean;
      return checkpointCommandWithFlags([subcommand || '', ...(extras || [])], { askMode, dryRun });
    }),
  );

program
  .command('undo')
  .description('Undo the last snapshot-attributed agent iteration (ADR 0002)')
  .action(() =>
    runHandler(() => {
      const askMode = program.getOptionValue('ask') as boolean;
      const dryRun = program.getOptionValue('dryRun') as boolean;
      return undoCommandWithFlags([], { askMode, dryRun });
    }),
  );

program
  .command('redo')
  .description('Redo the last undone agent iteration (cancels the undo staging)')
  .action(() =>
    runHandler(() => {
      const askMode = program.getOptionValue('ask') as boolean;
      const dryRun = program.getOptionValue('dryRun') as boolean;
      return redoCommandWithFlags([], { askMode, dryRun });
    }),
  );

program
  .command('inspect')
  .description('Inspect the latest or selected execution journal')
  .argument('[runId]', 'execution run id')
  .action((runId?: string) => runHandler(() => inspectCommand(runId)));

program
  .command('sessions')
  .description('List persisted sessions for this project, prune expired ones, or export a transcript')
  .argument('[args...]', 'subcommand args: export <session-id> | --prune')
  .option('--prune', 'remove terminal sessions older than 90 days (or beyond the newest 500)')
  .option('--export', 'export a session transcript (session id as positional argument)')
  .option('--format <format>', 'export format (md|json)', 'md')
  .option('--out <file>', 'write the export to a file instead of stdout')
  .action((args: string[], opts?: { prune?: boolean; export?: boolean; format?: string; out?: string }) =>
    runHandler(() =>
      sessionsCliCommand(args || [], {
        prune: opts?.prune === true,
        export: opts?.export === true,
        format: opts?.format,
        out: opts?.out,
      }),
    ),
  );

program
  .command('approvals')
  .description('List or revoke saved approval rules for this project')
  .argument('[args...]', 'subcommand args: list | revoke <rule-id>')
  .action((args: string[]) => runHandler(() => approvalsCommand(args || [])));

program
  .command('acp')
  .description('Run as an Agent Client Protocol agent over stdio (for editor clients)')
  .option(
    '--print-logs',
    'write diagnostics to stderr (already the only log channel; accepted for client compatibility)',
  )
  .action(async () => {
    // Direct stdio transport — deliberately NOT runHandler: stdout must
    // carry protocol messages only, with no banners or wrappers (#128).
    const { AcpServer } = await import('./acp/acp-server');
    const server = new AcpServer({ input: process.stdin, output: process.stdout });
    await server.run();
  });

program
  .command('replay')
  .description('Replay the latest or selected execution journal event timeline')
  .argument('[runId]', 'execution run id')
  .action((runId?: string) => runHandler(() => replayCommand(runId)));

program
  .command('onboard')
  .description('First-time setup wizard — configure API keys and provider')
  .option('-r, --reset', 'Reset configuration and re-run setup')
  .action((opts?: { reset?: boolean }) => runHandler(() => onboardCommand(opts?.reset)));

// Auth command family
const auth = program
  .command('auth')
  .description('Manage provider authentication and configuration')
  .action(() => runHandler(() => authListCommand()));

auth
  .command('add')
  .description('Add and validate a new provider')
  .action(() => runHandler(() => authAddCommand()));

auth
  .command('list')
  .description('List configured providers')
  .action(() => runHandler(() => authListCommand()));

auth
  .command('test')
  .description('Test provider credentials')
  .argument('[provider]', 'provider name (e.g. openai, nvidia, groq)')
  .action((provider?: string) => runHandler(() => authTestCommand(provider)));

auth
  .command('switch')
  .description('Switch active provider')
  .action(() => runHandler(() => authSwitchCommand()));

auth
  .command('remove')
  .description('Remove provider credentials')
  .argument('[provider]', 'provider name')
  .action((provider?: string) => runHandler(() => authRemoveCommand(provider)));

auth
  .command('logout')
  .description('Remove all credentials and reset configuration')
  .action(() => runHandler(() => authLogoutCommand()));

// Override unknown command behavior
program.exitOverride();

(async () => {
  try {
    const { hydrateKnownSecrets } = await import('./utils/keychain');
    await hydrateKnownSecrets();
  } catch {
    // Secret hydration is best-effort.
  }

  const { showSplash, showMiniSplash } = await import('./utils/splash');
  if (process.env.CODETHON_DEBUG === '1') {
    console.error('[codethon] debug mode enabled (CODETHON_DEBUG=1)');
  }
  const outputFlag = parseOutputFlag(process.argv.slice(2));
  if (outputFlag.invalidValue !== undefined) {
    console.error(`[codethon] invalid --output value "${outputFlag.invalidValue}". Expected "text" or "json".`);
    process.exitCode = 1;
    return;
  }
  const isJsonOutput = outputFlag.mode === 'json';
  const printFlag = hasPrintFlag(process.argv.slice(2));
  if (printFlag && isJsonOutput) {
    console.error('[codethon] --print cannot be combined with --output json. Pass one or the other.');
    process.exitCode = 1;
    return;
  }
  if (printFlag) {
    const printCommand = firstPositionalArg(process.argv.slice(2));
    if (printCommand !== 'execute' && printCommand !== 'auto' && printCommand !== 'build') {
      console.error(
        `[codethon] --print is only supported for "ct execute" and "ct build"${printCommand ? ` (got "ct ${printCommand}")` : ''}. Remove --print or use a supported command.`,
      );
      process.exitCode = 1;
      return;
    }
  }
  // Splash/hero are box-art surfaces: suppressed in --print (clean
  // stdout) and screen-reader mode (#105/#106).
  const displayMode = resolveDisplayMode(process.env, { isTTY: Boolean(process.stdout.isTTY) });
  const suppressSplash = printFlag || displayMode.surface === 'screen-reader';
  const firstArg = process.argv[2];
  const hasCommandValue = process.argv.slice(3).some((arg) => !arg.startsWith('-'));
  const userArgv = process.argv.slice(2);
  // Provider info only renders for real command/REPL runs; --version/--help
  // skip it entirely so conf/inquirer stay off the fast path.
  const wantsProviderInfo = !hasCliFlag(userArgv, '--version', '-V', '--help', '-h');
  const providerConfig = wantsProviderInfo ? await loadConfig() : null;
  const llm = providerConfig?.getLLMConfig();
  const providerCheck = providerConfig ? providerConfig.validateProviderConfig() : { ok: false, message: '' };

  // Launch REPL if no command was given (flags alone, e.g. `ct --ask`, still
  // open the workspace — unless they asked for --version/--help instead).
  if (firstPositionalArg(userArgv) === undefined && !hasCliFlag(userArgv, '--version', '-V', '--help', '-h')) {
    if (!suppressSplash) process.stdout.write(showSplash());
    if (!providerCheck.ok && !suppressSplash) {
      printHero(
        'Setup required',
        'No working AI provider is configured yet. CodeThon will guide you through setup before opening the REPL.',
        'setup',
        'First-run setup',
      );
    }

    if (!providerCheck.ok && process.stdout.isTTY && process.stdin.isTTY) {
      const setupResult = await onboardCommand(false);
      if (!setupResult.success) {
        console.log('');
        logger.warn('Continuing into the REPL with setup still incomplete.');
      }
    }

    const { replCommand, parseForkSpec } = await import('./commands/repl');
    // Commander hasn't parsed yet on this path, so read the flags directly.
    const ask = hasCliFlag(userArgv, '--ask', '-a');
    const dryRun = hasCliFlag(userArgv, '--dry-run', '-n');
    const resumeId = takeFlagValue(userArgv, '--resume');
    const forkRaw = takeFlagValue(userArgv, '--fork');
    const fork = forkRaw ? parseForkSpec(forkRaw) : undefined;
    await replCommand(ask, dryRun, {
      continue: hasCliFlag(userArgv, '--continue'),
      resumeId,
      forkId: fork?.sessionId,
      forkAtSeq: fork?.uptoSeq,
    });
    return;
  }

  // Show help
  if (
    firstArg === '--help' ||
    firstArg === '-h' ||
    firstArg === 'help' ||
    firstArg === 'commands' ||
    firstArg === '?'
  ) {
    if (!suppressSplash) process.stdout.write(showSplash());
    const { showCategorizedHelp } = await import('./utils/help');
    showCategorizedHelp();
    return;
  }

  // Show mini splash for main commands
  if ((firstArg === 'execute' && !hasCommandValue) || (firstArg === 'run' && !hasCommandValue)) {
    // Let Commander print the usage error directly. A "Running..." banner before a missing-arg
    // error makes the CLI feel broken.
  } else if (
    !suppressSplash &&
    !isJsonOutput &&
    (firstArg === 'execute' ||
      firstArg === 'build' ||
      firstArg === 'plan' ||
      firstArg === 'init' ||
      firstArg === 'model')
  ) {
    process.stdout.write(showMiniSplash());
    if (firstArg !== 'init') {
      printHero(
        `Running ct ${firstArg}`,
        providerCheck.ok
          ? `Using ${llm?.provider} · ${llm?.model || 'no model selected'}`
          : 'AI setup is still incomplete.',
        providerCheck.ok ? 'ready' : 'warning',
        providerCheck.ok ? 'Ready' : 'Check setup',
      );
    }
  }

  // Unknown commands — show error, not NL fallback
  if (firstArg && !firstArg.startsWith('-')) {
    const allSubs: string[] = [];
    for (const c of program.commands) {
      allSubs.push(c.name());
      if (c.commands) c.commands.forEach((s: any) => allSubs.push(`${c.name()} ${s.name()}`));
    }
    const isKnown = allSubs.includes(firstArg) || allSubs.includes(`${firstArg} add`);
    const isAuthSub = firstArg === 'auth';

    if (!isKnown && !isAuthSub) {
      console.log('');
      logger.error(
        `Unknown command: ${chalk.hex('#f7fff9').bold(firstArg)}${process.argv.slice(3).length > 0 ? ' ' + process.argv.slice(3).join(' ') : ''}`,
      );
      console.log('');
      logger.info(chalk.hex('#899691')('Did you mean:'));
      const suggestions = findScopedCommandSuggestions(firstArg, 'cli').slice(0, 5);
      for (const s of suggestions) {
        logger.info(`  ${chalk.hex('#74d7ff')(formatCliUsage(s))} ${chalk.hex('#899691')(s.description)}`);
      }
      if (suggestions.length === 0) {
        logger.info(`  ${chalk.hex('#74d7ff')('ct help')}`);
        logger.info(`  ${chalk.hex('#74d7ff')('ct auth add')}`);
        logger.info(`  ${chalk.hex('#74d7ff')('ct init')}`);
        logger.info(`  ${chalk.hex('#74d7ff')('ct plan')}`);
        logger.info(`  ${chalk.hex('#74d7ff')('ct execute "<goal>"')}`);
      }
      console.log('');
      logger.info(
        chalk.hex('#899691')('Run') +
          ` ${chalk.hex('#74d7ff')('ct help')} ${chalk.hex('#899691')('to see all commands.')}`,
      );
      process.exitCode = 1;
      return;
    }
  }

  // Parse normally
  try {
    program.parse(process.argv);
  } catch (e: any) {
    if (e.code === 'commander.unknownCommand') {
      logger.error(`Unknown command. Run ${chalk.hex('#74d7ff')('ct help')} to see available commands.`);
      process.exitCode = 1;
    } else if (e.exitCode === 0) {
      process.exit(0);
    } else {
      logger.error(`Error: ${e instanceof Error ? e.message : 'Unknown error'}`);
      process.exitCode = 1;
    }
  }
})();

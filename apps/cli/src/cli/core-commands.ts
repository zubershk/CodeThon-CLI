import type { Command } from 'commander';
import { hasPrintFlag } from '../utils/output-mode';

/**
 * Core command registrations (ADR 0007): everything that used to be wired
 * inline in index.ts (project, planning, build/exec, inspection and setup
 * commands). Registration only -- handlers live in src/commands/. Deps are
 * injected so this module never imports index.ts (no cycle).
 */

type Handler = <T extends { success: boolean; message: string }>(
  fn: () => Promise<T>,
  options?: { requiresAI?: boolean; commandName?: string },
) => void;

type Commands = typeof import('../commands');

export interface CoreCommandsDeps extends Pick<
  Commands,
  | 'initCommand'
  | 'modelCommand'
  | 'modelListCommand'
  | 'modelsListCommand'
  | 'configCommand'
  | 'roadmapCommand'
  | 'architectCommand'
  | 'planCommand'
  | 'scaffoldCommand'
  | 'debugCommand'
  | 'emergencyCommand'
  | 'deployCommand'
  | 'readmeCommand'
  | 'launchCommand'
  | 'startupCommand'
  | 'learnCommand'
  | 'statusCommand'
  | 'reviewCommand'
  | 'diffCommand'
  | 'clearCommand'
  | 'analyzeCommand'
  | 'buildCommand'
  | 'autofixCommand'
  | 'executeCommand'
  | 'runCommand'
  | 'shellCommand'
  | 'miniCommand'
  | 'doctorCommand'
  | 'explainCommand'
  | 'summarizeCommand'
  | 'recoverCommand'
  | 'onboardCommand'
> {
  runHandler: Handler;
}

export function registerCoreCommands(program: Command, deps: CoreCommandsDeps): void {
  const {
    runHandler,
    initCommand,
    modelCommand,
    modelListCommand,
    modelsListCommand,
    configCommand,
    roadmapCommand,
    architectCommand,
    planCommand,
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
    diffCommand,
    clearCommand,
    analyzeCommand,
    buildCommand,
    autofixCommand,
    executeCommand,
    runCommand,
    shellCommand,
    miniCommand,
    doctorCommand,
    explainCommand,
    summarizeCommand,
    recoverCommand,
    onboardCommand,
  } = deps;

  program
    .command('init')
    .description('Initialize a new CodeThon project')
    .action(() => runHandler(() => initCommand()));

  program
    .command('model')
    .description('Switch the AI model powering CodeThon agents (ct model sync refreshes the external catalog)')
    .argument(
      '[action]',
      'action: sync to refresh the external model catalog cache, list to show the provider API model IDs',
    )
    .option('--force', 'with sync: fetch even when the catalog cache is fresh')
    .option('--all', 'with list: include non-chat models')
    .option('--refresh', 'with list: fetch from the provider API instead of the cache')
    .action((action?: string, opts?: { force?: boolean; all?: boolean; refresh?: boolean }) =>
      runHandler(() => {
        if (action === 'sync') return modelCommand({ sync: true, force: opts?.force ?? false });
        if (action === 'list') return modelListCommand({ all: opts?.all ?? false, refresh: opts?.refresh ?? false });
        return modelCommand({ all: opts?.all ?? false });
      }),
    );

  program
    .command('models')
    .description('List available models across providers in provider/model format')
    .argument('[provider]', 'optional provider filter (e.g. nvidia, openai, anthropic)')
    .option('--all', 'include non-chat models')
    .action((provider?: string, opts?: { all?: boolean }) =>
      runHandler(() => modelsListCommand({ provider, all: opts?.all ?? false })),
    );

  program
    .command('config')
    .description('Inspect or update layered configuration (codethon.jsonc)')
    .argument('[action]', 'get [key] | set <key> <value> | validate')
    .argument('[args...]', 'arguments for the action')
    .option('--project', 'set: write the project file (.codethon/codethon.jsonc) instead of the global one')
    .option('--force', 'set: allow rewriting a JSONC file that contains comments')
    .option('--sources', 'get: list the config files that were merged')
    .action(
      (action: string | undefined, args: string[], opts?: { project?: boolean; force?: boolean; sources?: boolean }) =>
        runHandler(() =>
          configCommand(
            [action, ...(args || [])].filter((w): w is string => typeof w === 'string' && w.length > 0),
            { project: opts?.project, force: opts?.force, sources: opts?.sources },
          ),
        ),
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
    .option('--max-iterations <n>', 'cap on loop iterations')
    .option('--max-elapsed-ms <n>', 'hard cap on elapsed wall-clock time in ms')
    .option('--max-tokens <n>', 'hard cap on total tokens used')
    .option('--max-cost-usd <n>', 'hard cap on estimated cost in USD')
    .action((goal: string[], opts?: { resume?: string | boolean }) =>
      runHandler(
        () => {
          const ask = program.getOptionValue('ask') as boolean;
          const dryRun = program.getOptionValue('dryRun') as boolean;
          const tui = program.getOptionValue('tui') === true;
          const resume = opts?.resume === true ? {} : opts?.resume ? { sessionId: opts.resume } : undefined;
          return executeCommand(goal.join(' '), ask, dryRun, tui, resume, {
            printMode: hasPrintFlag(process.argv.slice(2)),
            maxIterations: program.getOptionValue('max-iterations')
              ? Number(program.getOptionValue('max-iterations'))
              : undefined,
            maxElapsedMs: program.getOptionValue('max-elapsed-ms')
              ? Number(program.getOptionValue('max-elapsed-ms'))
              : undefined,
            maxTokens: program.getOptionValue('max-tokens') ? Number(program.getOptionValue('max-tokens')) : undefined,
            maxCostUsd: program.getOptionValue('max-cost-usd')
              ? Number(program.getOptionValue('max-cost-usd'))
              : undefined,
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
            maxIterations: program.getOptionValue('max-iterations')
              ? Number(program.getOptionValue('max-iterations'))
              : undefined,
            maxElapsedMs: program.getOptionValue('max-elapsed-ms')
              ? Number(program.getOptionValue('max-elapsed-ms'))
              : undefined,
            maxTokens: program.getOptionValue('max-tokens') ? Number(program.getOptionValue('max-tokens')) : undefined,
            maxCostUsd: program.getOptionValue('max-cost-usd')
              ? Number(program.getOptionValue('max-cost-usd'))
              : undefined,
          });
        },
        { requiresAI: true, commandName: 'ct execute' },
      ),
    );

  program
    .command('run')
    .description('Run a goal via the server (non-interactive, for scripts and CI)')
    .argument('<goal>', 'goal to execute')
    .option('--stream', 'print SSE events to stderr as they happen')
    .action((goal: string, opts?: { stream?: boolean }) =>
      runHandler(() => runCommand(goal, { stream: opts?.stream ?? false })),
    );

  program
    .command('shell')
    .description('Run a shell command with live terminal output')
    .argument('[cmd...]', 'command to execute')
    .action((cmd: string[]) =>
      runHandler(() => {
        const askMode = program.getOptionValue('ask') as boolean;
        const dryRun = program.getOptionValue('dryRun') as boolean;
        return shellCommand(cmd, askMode, dryRun);
      }),
    );

  program
    .command('mini')
    .description('Minimal scrollback REPL interface')
    .action(() => runHandler(() => miniCommand()));

  program
    .command('doctor')
    .description('Run diagnostics — checks Node, config, auth, network, project')
    .action(() => runHandler(() => doctorCommand()));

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
    .command('onboard')
    .description('First-time setup wizard — configure API keys and provider')
    .option('-r, --reset', 'Reset configuration and re-run setup')
    .action((opts?: { reset?: boolean }) => runHandler(() => onboardCommand(opts?.reset)));
}

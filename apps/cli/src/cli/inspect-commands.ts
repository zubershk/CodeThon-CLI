import type { Command } from 'commander';

/**
 * Inspect / recover / ship command group (ADR 0007): git, test, profile,
 * memory, analytics, graph, checkpoint, undo, redo, inspect, sessions,
 * approvals, acp, replay. Registration only -- handlers live in
 * src/commands/. Deps are injected so this module never imports
 * index.ts (no cycle).
 */

type Handler = <T extends { success: boolean; message: string }>(fn: () => Promise<T>) => void;

type Commands = typeof import('../commands');

export interface InspectCommandsDeps {
  runHandler: Handler;
  gitCommandWithFlags: Commands['gitCommandWithFlags'];
  testGenCommandWithFlags: Commands['testGenCommandWithFlags'];
  profileCommand: Commands['profileCommand'];
  memoryCommand: Commands['memoryCommand'];
  analyticsCommand: Commands['analyticsCommand'];
  graphCommand: Commands['graphCommand'];
  checkpointCommandWithFlags: Commands['checkpointCommandWithFlags'];
  undoCommandWithFlags: Commands['undoCommandWithFlags'];
  redoCommandWithFlags: Commands['redoCommandWithFlags'];
  inspectCommand: Commands['inspectCommand'];
  sessionsCliCommand: Commands['sessionsCliCommand'];
  approvalsCommand: Commands['approvalsCommand'];
  replayCommand: Commands['replayCommand'];
}

export function registerInspectCommands(program: Command, deps: InspectCommandsDeps): void {
  const {
    runHandler,
    gitCommandWithFlags,
    testGenCommandWithFlags,
    profileCommand,
    memoryCommand,
    analyticsCommand,
    graphCommand,
    checkpointCommandWithFlags,
    undoCommandWithFlags,
    redoCommandWithFlags,
    inspectCommand,
    sessionsCliCommand,
    approvalsCommand,
    replayCommand,
  } = deps;

  // Global flags read from the program (same values the REPL passes).
  const flags = () => ({
    askMode: program.getOptionValue('ask') as boolean,
    dryRun: program.getOptionValue('dryRun') as boolean,
  });

  program
    .command('git')
    .description('Git integration — status, diff, commit suggestions, review, PR')
    .argument('[subcommand]', 'status|diff|suggest|review|pr|branch')
    .argument('[args...]', 'additional arguments')
    .action((subcommand?: string, extras?: string[]) =>
      runHandler(() => gitCommandWithFlags([subcommand || '', ...(extras || [])], flags())),
    );

  program
    .command('test')
    .description('Test agent — generate tests, analyze coverage, mutation testing')
    .argument('[subcommand]', 'status|generate|generate-all|coverage|mutate')
    .argument('[args...]', 'file path or directory')
    .action((subcommand?: string, extras?: string[]) =>
      runHandler(() => testGenCommandWithFlags([subcommand || '', ...(extras || [])], flags())),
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
      runHandler(() => checkpointCommandWithFlags([subcommand || '', ...(extras || [])], flags())),
    );

  program
    .command('undo')
    .description('Undo the last snapshot-attributed agent iteration (ADR 0002)')
    .action(() => runHandler(() => undoCommandWithFlags([], flags())));

  program
    .command('redo')
    .description('Redo the last undone agent iteration (cancels the undo staging)')
    .action(() => runHandler(() => redoCommandWithFlags([], flags())));

  program
    .command('inspect')
    .description('Inspect the latest or selected execution journal')
    .argument('[runId]', 'execution run id')
    .action((runId?: string) => runHandler(() => inspectCommand(runId)));

  program
    .command('sessions')
    .description('List, resume, fork, prune, or export sessions for this project')
    .argument(
      '[args...]',
      'subcommand args: list | resume <session-id> | fork <session-id>[@<seq>] | export <session-id> [--format md|json] [--out <file>] | --prune',
    )
    .option('--prune', 'remove terminal sessions older than 90 days (or beyond the newest 500)')
    .option('--export', 'export a session transcript (session id as positional argument)')
    .option('--format <format>', 'export format (md|json)', 'md')
    .option('--out <file>', 'write the export to a file instead of stdout')
    .option('--resume', 'resume a session (session id as positional argument)')
    .option('--fork', 'fork a session (session id[@<seq>] as positional argument)')
    .action(
      (
        args: string[],
        opts?: { prune?: boolean; export?: boolean; format?: string; out?: string; resume?: boolean; fork?: boolean },
      ) =>
        runHandler(() =>
          sessionsCliCommand(args || [], {
            prune: opts?.prune === true,
            export: opts?.export === true,
            format: opts?.format,
            out: opts?.out,
            resume: opts?.resume === true,
            fork: opts?.fork === true,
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
      const { AcpServer } = await import('../acp/acp-server');
      const server = new AcpServer({ input: process.stdin, output: process.stdout });
      await server.run();
    });

  program
    .command('replay')
    .description('Replay the latest or selected execution journal event timeline')
    .argument('[runId]', 'execution run id')
    .action((runId?: string) => runHandler(() => replayCommand(runId)));
}

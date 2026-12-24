#!/usr/bin/env node

import { Command } from 'commander';
import chalk from 'chalk';

import { lazy } from './utils/lazy';
import { loadDotenv } from './utils/dotenv';
import { runFirstRunSetup } from './utils/first-run-setup';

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
  modelListCommand,
  modelsListCommand,
  configCommand,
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
  shellCommand,
  miniCommand,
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

import { CODETHON_VERSION } from './utils/version';
import { registerOperateCommands } from './cli/operate-commands';
import { registerAuthCommands } from './cli/auth-commands';
import { registerInspectCommands } from './cli/inspect-commands';
import { registerCoreCommands } from './cli/core-commands';
import { setTerminalTitle } from './ui/terminal-title';
import { serviceCommand } from './commands/service';

// Lazy prompt/config loading (startup performance): inquirer (via prompt)
// and conf (via config) cost hundreds of ms to initialize; --version,
// --help and startup must not pay for them. Only real command runs do.
const loadPrompt = (): Promise<typeof import('./utils/prompt')> => import('./utils/prompt');
const loadConfig = (): Promise<typeof import('./utils/config')> => import('./utils/config');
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
// A missing required argument otherwise prints only
// "error: missing required argument 'file'" with no usage line.
// Must be set before subcommands are created (commander copies it to
// each subcommand at creation time).
program.showHelpAfterError('(add --help for additional information)');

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
  // Tab/title bar shows what is running (TTY only, escape-safe).
  const titleLabel = commandName.replace(/^ct\s*/, '');
  setTerminalTitle(titleLabel ? `ct · ${titleLabel}` : 'ct');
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
        // The logger prefix carries the status marker: never embed a second.
        const outcome = `${commandName} · ${took} · ${result.success ? 'complete' : 'failed'}`;
        if (result.success) logger.success(outcome);
        else logger.error(outcome);
      }
      // Title reflects the outcome in every output mode (TTY only).
      setTerminalTitle(`${result.success ? '◆' : '■'} ${titleLabel || 'ct'} · ${result.success ? 'done' : 'failed'}`);
      if (!result.success) process.exitCode = 1;
    })
    .catch((error) => {
      setTerminalTitle(`■ ${titleLabel || 'ct'} · failed`);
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

registerCoreCommands(program, {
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
});

registerOperateCommands(program, {
  runHandler,
  mcpCommand,
  worktreeCommand,
  completionCommand,
});

registerInspectCommands(program, {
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
});
registerAuthCommands(program, {
  runHandler,
  authAddCommand,
  authListCommand,
  authTestCommand,
  authSwitchCommand,
  authRemoveCommand,
  authLogoutCommand,
});

program
  .command('service')
  .description('Manage the background HTTP server')
  .argument('[sub]', 'subcommand: start | stop | status | set disabled <true|false>')
  .argument('[args...]', 'arguments for the subcommand')
  .action(async (sub: string | undefined, args: string[]) => {
    try {
      const result = await serviceCommand(
        [sub, ...(args || [])].filter((a): a is string => typeof a === 'string' && a.length > 0),
      );
      if (!result.success) process.exitCode = 1;
    } catch (e: any) {
      logger.error(e instanceof Error ? e.message : String(e));
      process.exitCode = 1;
    }
  });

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
      const setupOutcome = await runFirstRunSetup(() => onboardCommand(false));
      if (setupOutcome === 'cancelled') {
        // Cancelling a setup prompt (Ctrl+C / closed stdin) is a clean
        // exit, not an unhandled rejection with a stack trace (#292).
        console.log('');
        logger.info('Setup cancelled. Run ct auth add when you are ready, or set the provider key env var.');
        return;
      }
      if (setupOutcome === 'incomplete') {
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
      const suggestions = findScopedCommandSuggestions(firstArg, 'cli').slice(0, 5);
      if (suggestions.length > 0) {
        logger.info(chalk.hex('#899691')('Did you mean:'));
        for (const s of suggestions) {
          logger.info(`  ${chalk.hex('#74d7ff')(formatCliUsage(s))} ${chalk.hex('#899691')(s.description)}`);
        }
      } else {
        // Nothing close: offer real entry points instead of pretending
        // these are matches for the typo.
        logger.info(chalk.hex('#899691')('Try one of these:'));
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

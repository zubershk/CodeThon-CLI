import type { Command } from 'commander';
import type { CommandResult } from '@codethon/shared-types';
import type { McpCommandOptions } from '../commands/mcp';

/**
 * Operate command group (ADR 0007): serve, mcp, worktree, completion.
 * Registration only -- the handlers live in src/commands/. Deps are
 * injected so this module never imports index.ts (no cycle) and the
 * lazy command proxy stays owned by the entrypoint.
 */

type Handler = <T extends { success: boolean; message: string }>(fn: () => Promise<T>) => void;

export interface OperateCommandsDeps {
  runHandler: Handler;
  mcpCommand: (action?: string, name?: string, options?: McpCommandOptions) => Promise<CommandResult>;
  worktreeCommand: (
    action?: string,
    name?: string,
    options?: { force?: boolean; from?: string },
  ) => Promise<CommandResult>;
  completionCommand: (shell?: string) => CommandResult;
}

export function registerOperateCommands(program: Command, deps: OperateCommandsDeps): void {
  const { runHandler, mcpCommand, worktreeCommand, completionCommand } = deps;

  program
    .command('serve')
    .description('Start the local HTTP API server (SSE /execute stream; JS client: createClient)')
    .option('--port <port>', 'port to listen on (default: 4096)', '4096')
    .action((opts: { port: string }) =>
      runHandler(async () => {
        const { serveCommand } = await import('../server');
        const port = Number.parseInt(opts.port, 10);
        await serveCommand(Number.isFinite(port) ? port : 4096);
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
}

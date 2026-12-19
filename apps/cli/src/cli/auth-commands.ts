import type { Command } from 'commander';
import type { CommandResult } from '@codethon/shared-types';

/**
 * Auth command family (ADR 0007): `ct auth [add|list|test|switch|remove|
 * logout]`. Registration only -- handlers live in src/commands/auth.ts.
 * Deps are injected so this module never imports index.ts (no cycle).
 */

type Handler = <T extends { success: boolean; message: string }>(fn: () => Promise<T>) => void;

export interface AuthCommandsDeps {
  runHandler: Handler;
  authAddCommand: () => Promise<CommandResult>;
  authListCommand: () => Promise<CommandResult>;
  authTestCommand: (provider?: string) => Promise<CommandResult>;
  authSwitchCommand: () => Promise<CommandResult>;
  authRemoveCommand: (provider?: string) => Promise<CommandResult>;
  authLogoutCommand: () => Promise<CommandResult>;
}

export function registerAuthCommands(program: Command, deps: AuthCommandsDeps): void {
  const {
    runHandler,
    authAddCommand,
    authListCommand,
    authTestCommand,
    authSwitchCommand,
    authRemoveCommand,
    authLogoutCommand,
  } = deps;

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
}

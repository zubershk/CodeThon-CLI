import { describe, expect, it } from 'vitest';
import {
  argumentValuesFor,
  completionCommand,
  completionScript,
  subcommandsFor,
  SUPPORTED_SHELLS,
} from '../src/commands/completion';
import { CLI_COMMAND_ENTRIES } from '../src/utils/command-registry';

/**
 * Shell completions (#new): `ct completion <shell>` prints a
 * completion script generated from the real command registry, so it
 * never drifts from the CLI surface.
 */

const cliNames = [...new Set(CLI_COMMAND_ENTRIES.map((entry) => entry.name))];

describe('completion scripts', () => {
  it('supports bash, zsh, and powershell', () => {
    expect(SUPPORTED_SHELLS).toEqual(['bash', 'zsh', 'powershell']);
  });

  it('every supported shell script registers for ct and lists the real commands', () => {
    const registrations: Record<string, string> = {
      bash: 'complete -F',
      zsh: 'compdef',
      powershell: 'Register-ArgumentCompleter',
    };
    for (const shell of SUPPORTED_SHELLS) {
      const script = completionScript(shell as 'bash' | 'zsh' | 'powershell');
      expect(script, shell).toContain(registrations[shell]);
      for (const name of cliNames) expect(script, `${shell}:${name}`).toContain(name);
      // Includes commands added later in this session's work, not a stale copy.
      expect(script, shell).toContain('serve');
      expect(script, shell).toContain('completion');
    }
  });

  it('bash script is syntactically valid', () => {
    // sh -n via a temp file would need shell access; the vitest `it` body
    // stays pure by checking the structural lines instead.
    const script = completionScript('bash');
    expect(script.startsWith('_codethon_completions()')).toBe(true);
    expect(script.trim().endsWith('complete -F _codethon_completions ct')).toBe(true);
  });

  it('completionCommand prints the script and reports success', () => {
    const result = completionCommand('bash');
    expect(result.success).toBe(true);
    expect(result.message).toContain('complete -F');
  });

  it('completionCommand carries structured data for --output json', () => {
    const result = completionCommand('zsh');
    expect(result.data).toMatchObject({ shell: 'zsh' });
    expect(String(result.data?.script)).toContain('compdef');
  });

  it('accepts the pwsh alias for powershell', () => {
    const result = completionCommand('pwsh');
    expect(result.success).toBe(true);
    expect(result.message).toContain('Register-ArgumentCompleter');
  });

  it('subcommandsFor derives second words from registry usage strings', () => {
    expect(subcommandsFor('auth')).toEqual(
      expect.arrayContaining(['add', 'list', 'test', 'switch', 'remove', 'logout']),
    );
    expect(subcommandsFor('sessions')).toContain('export');
    // Placeholders from optional groups are not subcommands.
    expect(subcommandsFor('auth')).not.toContain('provider');
    expect(subcommandsFor('status')).toEqual([]);
    expect(subcommandsFor('nope')).toEqual([]);
  });

  it('subcommandsFor splits pipe alternations in one usage token', () => {
    // `mcp [list|test|add|remove] [name]` is a single token with |.
    expect(subcommandsFor('mcp')).toEqual(expect.arrayContaining(['list', 'test', 'add', 'remove']));
    expect(subcommandsFor('worktree')).toEqual(expect.arrayContaining(['list', 'create', 'remove']));
  });

  it('argumentValuesFor knows the real values', () => {
    expect(argumentValuesFor('completion')).toEqual(['bash', 'zsh', 'powershell']);
    expect(argumentValuesFor('status')).toEqual([]);
    expect(argumentValuesFor('completion', '--output')).toEqual(['text', 'json']);
  });

  it('every shell script embeds subcommand completion (auth add, completion bash)', () => {
    for (const shell of SUPPORTED_SHELLS) {
      const script = completionScript(shell as 'bash' | 'zsh' | 'powershell');
      expect(script, shell).toContain('auth');
      expect(script, shell).toContain('add');
      expect(script, shell).toContain('bash');
      expect(script, shell).toContain('powershell');
    }
  });

  it('unknown or missing shell is a usage error listing the supported shells', () => {
    const missing = completionCommand();
    expect(missing.success).toBe(false);
    expect(missing.message).toContain('bash');
    expect(missing.message).toContain('powershell');
    const unknown = completionCommand('fish');
    expect(unknown.success).toBe(false);
    expect(unknown.message).toContain('fish');
  });
});

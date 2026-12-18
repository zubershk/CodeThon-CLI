import type { CommandResult } from '@codethon/shared-types';
import { CLI_COMMAND_ENTRIES } from '../utils/command-registry';

/**
 * Shell completions: `ct completion <shell>` prints a completion
 * script generated from the real command registry, so it never drifts
 * from the CLI surface. No dependencies, no install step.
 */

export const SUPPORTED_SHELLS = ['bash', 'zsh', 'powershell'] as const;
export type SupportedShell = (typeof SUPPORTED_SHELLS)[number];

/** Top-level command names (deduped, CLI-visible only). */
export function completionCommandNames(): string[] {
  return [...new Set(CLI_COMMAND_ENTRIES.map((entry) => entry.name))];
}

const COMMON_FLAGS = [
  '--help',
  '--version',
  '--ask',
  '--dry-run',
  '--print',
  '--tui',
  '--no-tui',
  '--debug',
  '--output',
];

function shellQuoteList(values: string[]): string {
  return values.map((value) => `'${value.replace(/'/g, `'\\''`)}'`).join(' ');
}

export function completionScript(shell: SupportedShell): string {
  const commands = completionCommandNames();
  if (shell === 'bash') {
    return `_codethon_completions() {
  local cur
  cur="\${COMP_WORDS[COMP_CWORD]}"
  local commands="${commands.join(' ')}"
  local flags="${COMMON_FLAGS.join(' ')}"
  if [ "\${COMP_CWORD}" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
  else
    COMPREPLY=( $(compgen -W "$flags" -- "$cur") )
  fi
}
complete -F _codethon_completions ct`;
  }
  if (shell === 'zsh') {
    return `#compdef ct
_ct_completions() {
  local -a commands
  commands=(${shellQuoteList(commands)})
  if (( CURRENT == 2 )); then
    _describe 'command' commands
  else
    _arguments '*:flag:(--help --version --ask --dry-run --print --tui --no-tui --debug --output)'
  fi
}
compdef _ct_completions ct`;
  }
  return `Register-ArgumentCompleter -Native -CommandName ct -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $commands = @(${commands.map((c) => `'${c}'`).join(', ')})
  $flags = @(${COMMON_FLAGS.map((f) => `'${f}'`).join(', ')})
  $candidates = if ($commandAst.CommandElements.Count -le 2) { $commands } else { $flags }
  $candidates |
    Where-Object { $_ -like "$wordToComplete*" } |
    ForEach-Object { [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_) }
}`;
}

/** `ct completion <shell>`: print the script, or usage for unknown shells. */
export function completionCommand(shell?: string): CommandResult {
  const normalized = (shell ?? '').trim().toLowerCase();
  if (!normalized) {
    return {
      success: false,
      message: `Usage: ct completion <${SUPPORTED_SHELLS.join('|')}>`,
    };
  }
  const resolved = normalized === 'pwsh' ? 'powershell' : normalized;
  if (!(SUPPORTED_SHELLS as readonly string[]).includes(resolved)) {
    return {
      success: false,
      message: `Unsupported shell "${shell}". Supported: ${SUPPORTED_SHELLS.join(', ')}`,
    };
  }
  return { success: true, message: completionScript(resolved as SupportedShell) };
}

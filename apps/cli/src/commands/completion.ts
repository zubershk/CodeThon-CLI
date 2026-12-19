import type { CommandResult } from '@codethon/shared-types';
import { CLI_COMMAND_ENTRIES } from '../utils/command-registry';

/**
 * Shell completions: `ct completion <shell>` prints a completion
 * script generated from the real command registry, so it never drifts
 * from the CLI surface. No dependencies, no install step.
 *
 * Context-aware: the first word completes top-level commands, the
 * second completes subcommands derived from registry usage strings
 * (`auth add` -> auth: add), and known value flags complete their
 * real values (`completion` -> shells, `--output` -> text|json).
 */

export const SUPPORTED_SHELLS = ['bash', 'zsh', 'powershell'] as const;
export type SupportedShell = (typeof SUPPORTED_SHELLS)[number];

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

/** Top-level command names (deduped, CLI-visible only). */
export function completionCommandNames(): string[] {
  return [...new Set(CLI_COMMAND_ENTRIES.map((entry) => entry.name))];
}

/**
 * Second-word candidates for a command, derived from registry usage
 * strings: plain lowercase words after the command name, ignoring
 * placeholders (<id>), option flags (--prune), and alternations
 * (md|json).
 */
export function subcommandsFor(name: string): string[] {
  const subs = new Set<string>();
  for (const entry of CLI_COMMAND_ENTRIES) {
    if (entry.name !== name) continue;
    const tokens = entry.usage.trim().split(/\s+/).slice(1);
    let depth = 0;
    tokens.forEach((raw, i) => {
      // A token is inside an optional group if we are already nested or it
      // opens one. Bare words at the top level are subcommands; inside a
      // group, only words that precede a placeholder qualify (sessions
      // [export <id>] -> export) while trailing placeholders (auth test
      // [provider]) do not.
      const inside = depth > 0 || raw.startsWith('[');
      const clean = raw.replace(/[[\]]/g, '');
      const followedByPlaceholder = (tokens[i + 1] ?? '').startsWith('<');
      // A bracketed word alternation (mcp [list|test|add|remove]) is a set
      // of subcommands; a single bracketed word ([provider]) is a placeholder.
      const parts = clean.split('|');
      if (raw.startsWith('[') && parts.length > 1 && parts.every((part) => /^[a-z][a-z0-9-]*$/.test(part))) {
        for (const part of parts) subs.add(part);
      } else if (/^[a-z][a-z0-9-]*$/.test(clean) && (!inside || followedByPlaceholder)) {
        subs.add(clean);
      }
      depth = Math.max(0, depth + (raw.match(/\[/g)?.length ?? 0) - (raw.match(/\]/g)?.length ?? 0));
    });
  }
  return [...subs];
}

/** Real values for positional arguments and value flags, by command. */
export function argumentValuesFor(name: string, flag?: string): string[] {
  if (flag === '--output') return ['text', 'json'];
  if (name === 'completion') return [...SUPPORTED_SHELLS];
  return [];
}

/** Commands that have second-word candidates (for the shell case blocks). */
function subcommandTable(): Array<[string, string[]]> {
  return completionCommandNames()
    .map((name): [string, string[]] => [name, [...new Set([...subcommandsFor(name), ...argumentValuesFor(name)])]])
    .filter(([, subs]) => subs.length > 0);
}

const FLAG_VALUES: Array<[string, string[]]> = [['--output', argumentValuesFor('', '--output')]];

function shellQuoteList(values: string[]): string {
  return values.map((value) => `'${value.replace(/'/g, `'\\''`)}'`).join(' ');
}

function bashScript(): string {
  const caseLines = subcommandTable()
    .map(([name, subs]) => `    ${name}) sub="${subs.join(' ')}" ;;`)
    .join('\n');
  const flagCase = FLAG_VALUES.map(([flag, values]) => `    ${flag}) values="${values.join(' ')}" ;;`).join('\n');
  return `_codethon_completions() {
  local cur
  cur="\${COMP_WORDS[COMP_CWORD]}"
  local commands="${completionCommandNames().join(' ')}"
  local flags="${COMMON_FLAGS.join(' ')}"
  local sub=""
  local values=""
  if [ "\${COMP_CWORD}" -eq 1 ]; then
    COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
    return 0
  fi
  case "\${COMP_WORDS[1]}" in
${caseLines}
  esac
  if [ "\${COMP_CWORD}" -eq 2 ] && [ -n "$sub" ]; then
    COMPREPLY=( $(compgen -W "$sub" -- "$cur") )
    return 0
  fi
  case "\${COMP_WORDS[COMP_CWORD-1]}" in
${flagCase}
  esac
  if [ -n "$values" ]; then
    COMPREPLY=( $(compgen -W "$values" -- "$cur") )
    return 0
  fi
  COMPREPLY=( $(compgen -W "$flags" -- "$cur") )
}
complete -F _codethon_completions ct`;
}

function zshScript(): string {
  const caseLines = subcommandTable()
    .map(([name, subs]) => `    ${name}) _values 'subcommand' ${subs.join(' ')} ;;`)
    .join('\n');
  return `#compdef ct
_ct_completions() {
  local -a commands
  commands=(${shellQuoteList(completionCommandNames())})
  if (( CURRENT == 2 )); then
    _describe 'command' commands
    return
  fi
  case "\${words[2]}" in
${caseLines}
    *) _arguments '*:flag:(--help --version --ask --dry-run --print --tui --no-tui --debug --output)' ;;
  esac
}
compdef _ct_completions ct`;
}

function powershellScript(): string {
  const tableEntries = subcommandTable()
    .map(([name, subs]) => `  '${name}' = @(${subs.map((s) => `'${s}'`).join(', ')})`)
    .join('\n');
  return `$ctSubcommands = @{
${tableEntries}
}
Register-ArgumentCompleter -Native -CommandName ct -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)
  $commands = @(${completionCommandNames()
    .map((c) => `'${c}'`)
    .join(', ')})
  $flags = @(${COMMON_FLAGS.map((f) => `'${f}'`).join(', ')})
  $elements = $commandAst.CommandElements
  $candidates = if ($elements.Count -le 2) { $commands }
    elseif ($elements.Count -eq 3 -and $ctSubcommands.ContainsKey($elements[1].Value)) { $ctSubcommands[$elements[1].Value] }
    else { $flags }
  $candidates |
    Where-Object { $_ -like "$wordToComplete*" } |
    ForEach-Object { [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_) }
}`;
}

export function completionScript(shell: SupportedShell): string {
  if (shell === 'bash') return bashScript();
  if (shell === 'zsh') return zshScript();
  return powershellScript();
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
  const script = completionScript(resolved as SupportedShell);
  return { success: true, message: script, data: { shell: resolved, script } };
}

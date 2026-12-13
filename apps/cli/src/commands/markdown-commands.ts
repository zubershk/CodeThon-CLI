import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from '../utils/home';
import { discoverAgentPresets, parseFrontmatter, parseModelRef, type AgentPreset } from '../agents/agent-presets';

/**
 * Markdown user slash commands (#149): `.codethon/commands/*.md`
 * (project dirs walking cwd→root, nearest wins) plus the global
 * `~/.codethon/commands/` dir. Frontmatter: description, agent
 * (preset name from #150), model (`provider/model`). Body is a prompt
 * template with `$ARGUMENTS` and `$1..$9` expansion (whitespace-split,
 * no quote handling in v1). Shell-output injection is deliberately
 * NOT supported — templates expand to prompts only, executed through
 * the normal goal path and policy engine.
 *
 * Built-in commands always win on name collisions (user commands are
 * consulted only when no built-in handler matched).
 */

export interface UserSlashCommand {
  name: string;
  description: string;
  agent?: string;
  model?: string;
  template: string;
  source: string;
}

export interface DiscoverUserCommandsOptions {
  cwd: string;
  homeDir?: string;
  warn?: (msg: string) => void;
}

function collectMarkdownFiles(dir: string, out: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectMarkdownFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.md')) out.push(full);
  }
  return out;
}

export function parseUserSlashCommand(
  content: string,
  name: string,
  source: string,
): UserSlashCommand | { error: string } {
  const parsed = parseFrontmatter(content);
  if ('error' in parsed) return parsed;
  return {
    name,
    description: parsed.fields.description ?? '',
    agent: parsed.fields.agent || undefined,
    model: parsed.fields.model || undefined,
    template: parsed.body,
    source,
  };
}

export function discoverUserCommands(options: DiscoverUserCommandsOptions): Map<string, UserSlashCommand> {
  const warn = options.warn ?? ((msg: string) => console.error(`[codethon] warning: ${msg}`));
  const homeDir = options.homeDir ?? getCodeThonHome();
  const dirs: string[] = [];
  const globalDir = path.join(homeDir, 'commands');
  if (fs.existsSync(globalDir)) dirs.push(globalDir);

  const projectDirs: string[] = [];
  let dir = path.resolve(options.cwd);
  for (;;) {
    const candidate = path.join(dir, '.codethon', 'commands');
    if (fs.existsSync(candidate)) projectDirs.push(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dirs.push(...projectDirs.reverse());

  const commands = new Map<string, UserSlashCommand>();
  for (const baseDir of dirs) {
    for (const file of collectMarkdownFiles(baseDir)) {
      const rel = path.relative(baseDir, file).replace(/\\/g, '/').replace(/\.md$/, '');
      let content: string;
      try {
        content = fs.readFileSync(file, 'utf-8');
      } catch {
        warn(`user command ${file} unreadable; skipped`);
        continue;
      }
      const parsed = parseUserSlashCommand(content, rel, file);
      if ('error' in parsed) {
        warn(`user command ${file} skipped: ${parsed.error}`);
        continue;
      }
      commands.set(rel, parsed);
    }
  }
  return commands;
}

/** Expand `$ARGUMENTS` and `$1..$9` in a command template. */
export function expandCommandTemplate(template: string, argsText: string): string {
  const args = argsText.trim().split(/\s+/).filter(Boolean);
  return template
    .replaceAll('$ARGUMENTS', argsText.trim())
    .replace(/\$([1-9])/g, (_m, digit: string) => args[Number(digit) - 1] ?? '');
}

export type UserCommandInvocation =
  | { kind: 'nl'; text: string; command: UserSlashCommand }
  | {
      kind: 'execute';
      text: string;
      command: UserSlashCommand;
      executionContext?: string;
      modelOverride?: { provider: string; modelId: string };
      agentPreset?: AgentPreset;
    }
  | { kind: 'error'; message: string; command?: UserSlashCommand };

export interface ResolveUserCommandOptions extends DiscoverUserCommandsOptions {
  agentPresets?: Map<string, AgentPreset>;
}

/**
 * Resolve `/name args` against discovered user commands.
 * Returns null when no such command exists (caller falls through to
 * its normal unknown-command handling).
 */
export function resolveUserCommandInvocation(
  name: string,
  argsText: string,
  options: ResolveUserCommandOptions,
): UserCommandInvocation | null {
  const commands = discoverUserCommands(options);
  const command = commands.get(name);
  if (!command) return null;
  const text = expandCommandTemplate(command.template, argsText);
  const modelRef = command.model ? parseModelRef(command.model) : null;

  if (command.agent) {
    const presets =
      options.agentPresets ?? discoverAgentPresets({ cwd: options.cwd, homeDir: options.homeDir, warn: options.warn });
    const preset = presets.get(command.agent);
    if (!preset) {
      const available = [...presets.values()]
        .filter((p) => !p.hidden)
        .map((p) => p.name)
        .sort();
      return {
        kind: 'error',
        command,
        message: `Unknown agent preset "${command.agent}" for /${name}. Available: ${available.length ? available.join(', ') : '(none discovered)'}`,
      };
    }
    return {
      kind: 'execute',
      text,
      command,
      executionContext: preset.systemPrompt || undefined,
      modelOverride: modelRef ?? (preset.model ? (parseModelRef(preset.model) ?? undefined) : undefined),
      agentPreset: preset,
    };
  }
  if (modelRef) {
    return { kind: 'execute', text, command, modelOverride: modelRef };
  }
  return { kind: 'nl', text, command };
}

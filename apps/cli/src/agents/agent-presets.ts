import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from '../utils/home';
import type { McpPermission } from '../mcp/mcp-config';

/**
 * Markdown agent presets (#150): `.codethon/agents/*.md` discovered
 * from the global home dir plus every `.codethon/agents` walking from
 * cwd up to the filesystem root (nearest wins on name collisions).
 * Frontmatter subset (no YAML dependency): description, model
 * (`provider/model`), permission (allow|ask|deny), maxIterations,
 * hidden. Body is the preset's system prompt. Nested paths become
 * names (`team/reviewer.md` → `team/reviewer`).
 */

export interface AgentPreset {
  name: string;
  description: string;
  model?: string;
  permission?: McpPermission;
  maxIterations?: number;
  hidden: boolean;
  systemPrompt: string;
  source: string;
}

export interface DiscoverAgentPresetsOptions {
  cwd: string;
  homeDir?: string;
  warn?: (msg: string) => void;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/** Shared frontmatter subset parser (#149 reuses it for slash commands). */
export function parseFrontmatter(
  content: string,
): { fields: Record<string, string>; body: string } | { error: string } {
  const lines = content.split(/\r?\n/);
  const fields: Record<string, string> = {};
  let bodyStart = 0;
  if (lines[0]?.trim() === '---') {
    const end = lines.findIndex((l, i) => i > 0 && l.trim() === '---');
    if (end < 0) return { error: 'unterminated frontmatter' };
    for (let i = 1; i < end; i++) {
      const m = lines[i].match(/^([A-Za-z][\w-]*):\s*(.*)$/);
      if (m) fields[m[1]] = unquote(m[2]);
    }
    bodyStart = end + 1;
  }
  return { fields, body: lines.slice(bodyStart).join('\n').trim() };
}

/** Parse one preset file. Returns null (with warning reason) when malformed. */
export function parseAgentPresetFile(
  content: string,
  name: string,
  source: string,
): { preset: AgentPreset } | { error: string } {
  const parsed = parseFrontmatter(content);
  if ('error' in parsed) return parsed;
  const { fields, body } = parsed;
  const permissionRaw = fields.permission?.toLowerCase();
  const permission: McpPermission | undefined =
    permissionRaw === 'allow' || permissionRaw === 'ask' || permissionRaw === 'deny' ? permissionRaw : undefined;
  const maxIterationsRaw = Number.parseInt(fields.maxIterations ?? '', 10);
  return {
    preset: {
      name,
      description: fields.description ?? '',
      model: fields.model || undefined,
      permission,
      maxIterations: Number.isFinite(maxIterationsRaw) && maxIterationsRaw > 0 ? maxIterationsRaw : undefined,
      hidden: fields.hidden?.toLowerCase() === 'true',
      systemPrompt: body,
      source,
    },
  };
}

export function collectMarkdownFiles(dir: string, out: string[] = []): string[] {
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

/**
 * Discover presets: global dir first, then project dirs far→near
 * (cwd upward), so nearer definitions win name collisions.
 */
export function discoverAgentPresets(options: DiscoverAgentPresetsOptions): Map<string, AgentPreset> {
  const warn = options.warn ?? ((msg: string) => console.error(`[codethon] warning: ${msg}`));
  const homeDir = options.homeDir ?? getCodeThonHome();
  const dirs: string[] = [];
  const globalDir = path.join(homeDir, 'agents');
  if (fs.existsSync(globalDir)) dirs.push(globalDir);

  const projectDirs: string[] = [];
  let dir = path.resolve(options.cwd);
  for (;;) {
    const candidate = path.join(dir, '.codethon', 'agents');
    if (fs.existsSync(candidate)) projectDirs.push(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dirs.push(...projectDirs.reverse());

  const presets = new Map<string, AgentPreset>();
  for (const baseDir of dirs) {
    for (const file of collectMarkdownFiles(baseDir)) {
      const rel = path.relative(baseDir, file).replace(/\\/g, '/').replace(/\.md$/, '');
      let content: string;
      try {
        content = fs.readFileSync(file, 'utf-8');
      } catch {
        warn(`agent preset ${file} unreadable; skipped`);
        continue;
      }
      const parsed = parseAgentPresetFile(content, rel, file);
      if ('error' in parsed) {
        warn(`agent preset ${file} skipped: ${parsed.error}`);
        continue;
      }
      presets.set(rel, parsed.preset);
    }
  }
  return presets;
}

export interface AgentMention {
  preset: AgentPreset;
  /** Prompt text after the `@name` token. */
  rest: string;
}

/**
 * Parse a leading `@preset-name rest…` mention (#160). Returns null
 * when the text is not a mention at all; an `{error}` result when it
 * looks like a mention but the preset is unknown (visible presets
 * listed, hidden omitted).
 */
export function parseAgentMention(
  text: string,
  presets: Map<string, AgentPreset>,
): AgentMention | { error: string } | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('@')) return null;
  const spaceIdx = trimmed.indexOf(' ');
  const name = spaceIdx >= 0 ? trimmed.slice(1, spaceIdx) : trimmed.slice(1);
  if (!name) return null;
  const preset = presets.get(name);
  if (!preset) {
    const available = [...presets.values()]
      .filter((p) => !p.hidden)
      .map((p) => p.name)
      .sort();
    return {
      error: `Unknown agent preset "@${name}". Available: ${available.length ? available.join(', ') : '(none discovered)'}`,
    };
  }
  return { preset, rest: spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '' };
}

/** Split a `provider/model` preset value on the first slash. */
export function parseModelRef(value: string): { provider: string; modelId: string } | null {
  const slash = value.indexOf('/');
  if (slash <= 0 || slash === value.length - 1) return null;
  return { provider: value.slice(0, slash), modelId: value.slice(slash + 1) };
}

import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from '../utils/home';
import { collectMarkdownFiles, parseFrontmatter } from '../agents/agent-presets';

/**
 * Skills discovery (#151): `.codethon/skills/<name>/SKILL.md` bundles
 * (project dirs walking cwd→root, nearest wins) plus the global
 * `~/.codethon/skills/` dir. Frontmatter: `name` (defaults to the
 * directory name), `description`. Body is the skill instruction
 * bundle, size-capped on load. Invocation is by exact name as the
 * first token of a prompt (`/deploy-prod now`): the skill body is
 * prepended as context and the remainder is the prompt. Skills carry
 * no execution semantics of their own — they shape the prompt that
 * the normal goal path then executes under the usual policy gates.
 */

export interface Skill {
  name: string;
  description: string;
  body: string;
  source: string;
}

export interface DiscoverSkillsOptions {
  cwd: string;
  homeDir?: string;
  warn?: (msg: string) => void;
}

const MAX_SKILL_CHARS = 20_000;

export function parseSkillFile(content: string, dirName: string, source: string): Skill | { error: string } {
  const parsed = parseFrontmatter(content);
  if ('error' in parsed) return parsed;
  const body =
    parsed.body.length > MAX_SKILL_CHARS
      ? `${parsed.body.slice(0, MAX_SKILL_CHARS)}\n…[skill truncated at ${MAX_SKILL_CHARS} chars]`
      : parsed.body;
  return {
    name: parsed.fields.name?.trim() || dirName,
    description: parsed.fields.description ?? '',
    body,
    source,
  };
}

export function discoverSkills(options: DiscoverSkillsOptions): Map<string, Skill> {
  const warn = options.warn ?? ((msg: string) => console.error(`[codethon] warning: ${msg}`));
  const homeDir = options.homeDir ?? getCodeThonHome();
  const dirs: string[] = [];
  const globalDir = path.join(homeDir, 'skills');
  if (fs.existsSync(globalDir)) dirs.push(globalDir);

  const projectDirs: string[] = [];
  let dir = path.resolve(options.cwd);
  for (;;) {
    const candidate = path.join(dir, '.codethon', 'skills');
    if (fs.existsSync(candidate)) projectDirs.push(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  dirs.push(...projectDirs.reverse());

  const skills = new Map<string, Skill>();
  for (const baseDir of dirs) {
    for (const file of collectMarkdownFiles(baseDir)) {
      if (path.basename(file) !== 'SKILL.md') continue;
      const dirName = path.basename(path.dirname(file));
      let content: string;
      try {
        content = fs.readFileSync(file, 'utf-8');
      } catch {
        warn(`skill ${file} unreadable; skipped`);
        continue;
      }
      const parsed = parseSkillFile(content, dirName, file);
      if ('error' in parsed) {
        warn(`skill ${file} skipped: ${parsed.error}`);
        continue;
      }
      skills.set(parsed.name, parsed);
    }
  }
  return skills;
}

export interface SkillInvocation {
  skill: Skill;
  /** Prompt text with the skill body prepended as context. */
  text: string;
  /** Remainder after `/name` (may be empty). */
  rest: string;
}

/**
 * Resolve a leading `/skill-name rest...` prompt against discovered
 * skills. Returns null when the first token is not a known skill
 * (caller falls through to its normal handling).
 */
export function resolveSkillInvocation(promptText: string, skills: Map<string, Skill>): SkillInvocation | null {
  const trimmed = promptText.trim();
  if (!trimmed.startsWith('/')) return null;
  const spaceIdx = trimmed.indexOf(' ');
  const name = spaceIdx >= 0 ? trimmed.slice(1, spaceIdx) : trimmed.slice(1);
  const skill = skills.get(name);
  if (!skill) return null;
  const rest = spaceIdx >= 0 ? trimmed.slice(spaceIdx + 1).trim() : '';
  return {
    skill,
    rest,
    text: rest ? `${skill.body}\n\n---\n${rest}` : skill.body,
  };
}

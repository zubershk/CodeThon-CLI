import fs from 'fs';
import path from 'path';
import type { CommandResult } from '@codethon/shared-types';
import { logger } from '../utils';
import { findLayeredConfigFiles, loadLayeredConfig, parseJsonc, stripJsonc } from '../utils/layered-config';
import { getCodeThonHome } from '../utils/home';
import { getLLMConfig, setLLMConfig, validateProviderConfig } from '../utils/config';
import { writeFileAtomic } from '../utils/file-utils';

/**
 * `ct config` (#289): inspect and update the layered `codethon.jsonc`
 * configuration non-interactively so every wizard action is also
 * possible from automation.
 *
 * - `get [dotted.key] [--sources]`: effective merged config
 * - `set <dotted.key> <value> [--project] [--force]`: write the global
 *   (or project) file; values parse as JSON when possible, else string
 * - `validate`: per-file parse + known-key schema check
 *
 * `set` rewrites the target file as plain JSON, so it refuses to touch a
 * file containing comments/trailing commas unless `--force` is given.
 */

export interface ConfigCommandOptions {
  /** set: write `.codethon/codethon.jsonc` in the project instead of the global file. */
  project?: boolean;
  /** set: allow rewriting a JSONC file that contains comments/trailing commas. */
  force?: boolean;
  /** get: list the config files that were merged. */
  sources?: boolean;
  /** Test seams. */
  homeDir?: string;
  cwd?: string;
  /** validate: provider/credential check (defaults to the real LLM config check). */
  validateProvider?: () => { ok: true } | { ok: false; message: string };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function sectionValue(section: unknown, key: string): unknown {
  return isRecord(section) ? section[key] : undefined;
}

export function dottedGet(obj: unknown, key: string): unknown {
  let cur: unknown = obj;
  for (const part of key.split('.')) {
    if (!isRecord(cur)) return undefined;
    cur = cur[part];
  }
  return cur;
}

export function dottedSet(obj: Record<string, unknown>, key: string, value: unknown): void {
  const parts = key.split('.');
  let cur: Record<string, unknown> = obj;
  for (const part of parts.slice(0, -1)) {
    if (!isRecord(cur[part])) cur[part] = {};
    cur = cur[part] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]] = value;
}

/** `5` → number, `true` → boolean, `"x"`/`allow` → string, `{...}` → object. */
export function parseConfigValue(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return raw;
  }
}

/** Schema checks for known layered keys (unknown keys are allowed by design). */
export function validateConfigKey(key: string, value: unknown): string | null {
  if (key === 'theme') return typeof value === 'string' ? null : 'theme must be a string';
  if (key === 'compaction.bufferPercent') {
    return typeof value === 'number' && value >= 5 && value <= 50
      ? null
      : 'compaction.bufferPercent must be a number between 5 and 50';
  }
  if (key === 'toolOutput.maxChars') {
    return typeof value === 'number' && value >= 200 && value <= 200_000
      ? null
      : 'toolOutput.maxChars must be a number between 200 and 200000';
  }
  if (key === 'permissions') {
    return isRecord(value) || Array.isArray(value) ? null : 'permissions must be an object or array';
  }
  if (key.startsWith('permissions.')) {
    const ok =
      value === 'allow' ||
      value === 'ask' ||
      value === 'deny' ||
      isRecord(value) ||
      (Array.isArray(value) && value.every(isRecord));
    return ok ? null : 'permission values must be allow | ask | deny or a pattern object';
  }
  // LLM config keys (#289): mirrored into the Conf store by configSetCommand.
  if (key === 'llm.provider') {
    const valid = ['nvidia', 'openai', 'anthropic', 'groq', 'deepseek', 'together', 'ollama', 'local-server'];
    return valid.includes(value as string) ? null : `llm.provider must be one of ${valid.join(', ')}`;
  }
  if (key === 'llm.model')
    return typeof value === 'string' && value.length > 0 ? null : 'llm.model must be a non-empty string';
  if (key === 'llm.baseURL') return typeof value === 'string' ? null : 'llm.baseURL must be a string';
  if (key === 'llm.temperature') {
    return typeof value === 'number' && value >= 0 && value <= 2
      ? null
      : 'llm.temperature must be a number between 0 and 2';
  }
  if (key === 'llm.maxTokens') {
    return typeof value === 'number' && value >= 1 && value <= 1_000_000
      ? null
      : 'llm.maxTokens must be a number between 1 and 1000000';
  }
  if (key.startsWith('llm.')) return null; // future LLM keys are allowed by design
  return null;
}

export function configGetCommand(key: string | undefined, opts: ConfigCommandOptions = {}): CommandResult {
  const cwd = opts.cwd ?? process.cwd();
  const { config, sources } = loadLayeredConfig({ cwd, homeDir: opts.homeDir });
  if (opts.sources) {
    logger.info(sources.length ? `Config files (low → high priority):` : 'No config files found.');
    for (const s of sources) logger.info(`  ${s}`);
  }
  if (key) {
    // LLM config keys live in the Conf store (#289): read them live so
    // `ct config get llm.provider` reflects what the wizards would see.
    if (key.startsWith('llm.')) {
      const live = getLLMConfig();
      const llmKey = key.slice(4);
      const value = (live as unknown as Record<string, unknown>)[llmKey];
      if (value === undefined) {
        logger.warn(`Not set: ${key}`);
        return { success: false, message: `Not set: ${key}` };
      }
      logger.info(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
      return { success: true, message: key, data: { key, value, source: 'conf-store' } };
    }
    const value = dottedGet(config, key);
    if (value === undefined) {
      logger.warn(`Not set: ${key}`);
      return { success: false, message: `Not set: ${key}` };
    }
    logger.info(typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    return { success: true, message: key, data: { key, value } };
  }
  logger.info(JSON.stringify(config, null, 2));
  return { success: true, message: 'Effective config', data: { config, sources } };
}

export function configSetCommand(key: string, raw: string, opts: ConfigCommandOptions = {}): CommandResult {
  const cwd = opts.cwd ?? process.cwd();
  const homeDir = opts.homeDir ?? getCodeThonHome();
  const file = opts.project ? path.join(cwd, '.codethon', 'codethon.jsonc') : path.join(homeDir, 'codethon.jsonc');
  const value = parseConfigValue(raw);

  const problem = validateConfigKey(key, value);
  if (problem) {
    logger.error(`${problem} (got ${JSON.stringify(value)})`);
    return { success: false, message: problem };
  }

  let existing: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    const text = fs.readFileSync(file, 'utf-8');
    if (stripJsonc(text) !== text && !opts.force) {
      logger.error(`${file} contains comments or trailing commas; rewriting it would lose them.`);
      logger.info('Re-run with --force to overwrite it as plain JSON.');
      return { success: false, message: 'Refusing to rewrite a JSONC file with comments (use --force)' };
    }
    let parsed: unknown;
    try {
      parsed = parseJsonc(text);
    } catch (err) {
      logger.error(`${file} is not valid JSONC: ${err instanceof Error ? err.message : String(err)}`);
      return { success: false, message: 'Invalid JSONC' };
    }
    if (!isRecord(parsed)) {
      logger.error(`${file}: top level must be an object`);
      return { success: false, message: 'Top level must be an object' };
    }
    existing = parsed;
  }

  dottedSet(existing, key, value);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  writeFileAtomic(file, JSON.stringify(existing, null, 2) + '\n');

  // LLM config keys are also mirrored into the Conf store (#289) so that
  // `ct config set llm.provider nvidia` takes effect immediately for the
  // wizards and `getLLMConfig()`.
  let confNote = '';
  if (key.startsWith('llm.')) {
    const live = getLLMConfig();
    const current = { ...live };
    (current as unknown as Record<string, unknown>)[key.slice(4)] = value;
    const { apiKey: _, ...safe } = current;
    setLLMConfig(safe);
    confNote = ' (also written to the LLM config store)';
  }
  logger.success(`Set ${key} = ${JSON.stringify(value)} in ${file}${confNote}`);

  // Report the merged value: a nearer layer may shadow what we wrote.
  const effective = dottedGet(loadLayeredConfig({ cwd, homeDir }).config, key);
  if (JSON.stringify(effective) !== JSON.stringify(value)) {
    logger.warn(
      `Effective value is still ${JSON.stringify(effective)} - a higher-priority config layer overrides ${key}.`,
    );
  } else {
    logger.info(`Effective value: ${JSON.stringify(effective)}`);
  }
  return { success: true, message: `Set ${key}`, data: { key, value, file, effective } };
}

export function configValidateCommand(opts: ConfigCommandOptions = {}): CommandResult {
  const cwd = opts.cwd ?? process.cwd();
  const homeDir = opts.homeDir ?? getCodeThonHome();
  const problems: string[] = [];
  const files = findLayeredConfigFiles(cwd, homeDir);

  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = parseJsonc(fs.readFileSync(file, 'utf-8'));
    } catch (err) {
      problems.push(`${file}: ${err instanceof Error ? err.message : String(err)}`);
      continue;
    }
    if (!isRecord(parsed)) {
      problems.push(`${file}: top level must be an object`);
      continue;
    }
    const llmSection = isRecord(parsed.llm) ? parsed.llm : {};
    const entries: [string, unknown][] = [
      ['theme', parsed.theme],
      ['compaction.bufferPercent', sectionValue(parsed.compaction, 'bufferPercent')],
      ['toolOutput.maxChars', sectionValue(parsed.toolOutput, 'maxChars')],
      ['permissions', parsed.permissions],
      // LLM keys are stored in the Conf store, but validate their shape
      // if they appear in a layered file (#289).
      ['llm.provider', llmSection.provider],
      ['llm.model', llmSection.model],
      ['llm.baseURL', llmSection.baseURL],
      ['llm.temperature', llmSection.temperature],
      ['llm.maxTokens', llmSection.maxTokens],
    ];
    for (const [key, value] of entries) {
      if (value === undefined) continue;
      const problem = validateConfigKey(key, value);
      if (problem) problems.push(`${file}: ${problem}`);
    }
  }

  if (problems.length > 0) {
    for (const p of problems) logger.error(`  ${p}`);
    return { success: false, message: `${problems.length} config problem(s)`, data: { problems } };
  }

  // Provider/credential state lives in the Conf-backed store, not the
  // layered files, but `validate` should cover everything configurable.
  const checkProvider = opts.validateProvider ?? validateProviderConfig;
  const provider = checkProvider();
  if (!provider.ok) {
    logger.error(`  ${provider.message}`);
    return { success: false, message: provider.message, data: { problems: [provider.message] } };
  }

  logger.success(
    files.length > 0
      ? `Layered configuration is valid (${files.length} file(s)).`
      : 'No config files found; defaults are valid.',
  );
  return { success: true, message: 'Configuration valid' };
}

/** Dispatcher shared by the CLI registration and the REPL. */
export async function configCommand(words: string[], opts: ConfigCommandOptions = {}): Promise<CommandResult> {
  const [sub, ...rest] = words;
  if (!sub || sub === 'get') return configGetCommand(rest[0], opts);
  if (sub === 'set') {
    const [key, ...valueParts] = rest;
    if (!key || valueParts.length === 0) {
      logger.warn('Usage: ct config set <dotted.key> <value> [--project] [--force]');
      return { success: false, message: 'Missing key or value' };
    }
    return configSetCommand(key, valueParts.join(' '), opts);
  }
  if (sub === 'validate') return configValidateCommand(opts);
  logger.warn(`Unknown config subcommand: ${sub}. Usage: ct config [get [key] | set <key> <value> | validate]`);
  return { success: false, message: `Unknown config subcommand: ${sub}` };
}

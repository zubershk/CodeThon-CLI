import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from './home';

/**
 * Layered `codethon.jsonc` config (#152): global file under
 * CODETHON_HOME, then `.codethon/codethon.jsonc` from the filesystem
 * root down to cwd (near wins). Merge: objects deep-merge, arrays
 * concatenate, scalars override. JSONC = JSON + comments + trailing
 * commas (small dedicated stripper below — no new dependency).
 * String values support `{env:NAME}` and `{file:relative-or-absolute}`
 * substitution (file paths resolve relative to the defining file).
 *
 * This layer owns NEW keys (`compaction`, `toolOutput`, `snapshots`,
 * `keybinds`, `diagnostics`, `theme`); the existing Conf-backed
 * llm/formatter config stays authoritative for its keys.
 */

export interface LayeredConfig {
  compaction?: { bufferPercent?: number };
  toolOutput?: { maxChars?: number };
  /** Git-shadow snapshots (#162): raw section, validated by sessions/git-shadow-snapshots. */
  snapshots?: Record<string, unknown>;
  /** REPL keybind chords (#164): raw action→chord(s) map, validated by commands/repl-keybinds. */
  keybinds?: Record<string, unknown>;
  /** Diagnostics checks (#169): raw section, validated by utils/diagnostics. */
  diagnostics?: Record<string, unknown>;
  /** Theme palette name (#163): resolved/validated by ui/theme, not here. */
  theme?: string;
  /** Per-tool permissions (#284): raw section, validated by utils/approval-rules. */
  permissions?: unknown;
  /** Plugins (#288): raw list of {name, path, enabled}; validated/loaded by cil/plugins. */
  plugins?: unknown;
  [key: string]: unknown;
}

export interface LoadLayeredConfigOptions {
  cwd: string;
  homeDir?: string;
  warn?: (msg: string) => void;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Strip // and block comments + trailing commas, respecting strings. */
export function stripJsonc(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"') {
      // Copy the whole string verbatim.
      out += ch;
      i++;
      while (i < text.length) {
        const c = text[i];
        out += c;
        i++;
        if (c === '\\') {
          if (i < text.length) {
            out += text[i];
            i++;
          }
        } else if (c === '"') {
          break;
        }
      }
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === ',') {
      // Drop trailing commas (only whitespace/comments before } or ]).
      let j = i + 1;
      while (j < text.length && /\s/.test(text[j])) j++;
      if (text[j] === '}' || text[j] === ']') {
        i++;
        continue;
      }
    }
    out += ch;
    i++;
  }
  return out;
}

export function parseJsonc(text: string): unknown {
  return JSON.parse(stripJsonc(text)) as unknown;
}

/** Deep-merge overlay onto base: objects merge, arrays concat, scalars override. */
export function mergeConfigs(base: unknown, overlay: unknown): unknown {
  if (Array.isArray(base) && Array.isArray(overlay)) return [...base, ...overlay];
  if (isRecord(base) && isRecord(overlay)) {
    const out: Record<string, unknown> = { ...base };
    for (const [key, value] of Object.entries(overlay)) {
      out[key] = key in out ? mergeConfigs(out[key], value) : value;
    }
    return out;
  }
  return overlay === undefined ? base : overlay;
}

function substituteString(value: string, baseDir: string, warn: (msg: string) => void): string {
  return value
    .replace(/\{env:([^{}]+)\}/g, (_m, name: string) => {
      const v = process.env[name.trim()];
      if (v === undefined) {
        warn(`config substitution: env var ${name.trim()} is not set (using empty string)`);
        return '';
      }
      return v;
    })
    .replace(/\{file:([^{}]+)\}/g, (_m, rel: string) => {
      const target = path.resolve(baseDir, rel.trim());
      try {
        return fs.readFileSync(target, 'utf-8').trim();
      } catch {
        warn(`config substitution: cannot read file ${target} (using empty string)`);
        return '';
      }
    });
}

function substituteValues(value: unknown, baseDir: string, warn: (msg: string) => void): unknown {
  if (typeof value === 'string') return substituteString(value, baseDir, warn);
  if (Array.isArray(value)) return value.map((v) => substituteValues(v, baseDir, warn));
  if (isRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = substituteValues(v, baseDir, warn);
    return out;
  }
  return value;
}

/** Ordered config files, lowest priority first (global → far project → near project). */
export function findLayeredConfigFiles(cwd: string, homeDir: string = getCodeThonHome()): string[] {
  const files: string[] = [];
  const globalFile = path.join(homeDir, 'codethon.jsonc');
  if (fs.existsSync(globalFile)) files.push(globalFile);
  const projectFiles: string[] = [];
  let dir = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(dir, '.codethon', 'codethon.jsonc');
    if (fs.existsSync(candidate)) projectFiles.push(candidate);
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  files.push(...projectFiles.reverse());
  return files;
}

export interface LoadedLayeredConfig {
  config: LayeredConfig;
  sources: string[];
}

/** Load + merge all layers. Malformed layers warn and are skipped; never throws. */
export function loadLayeredConfig(options: LoadLayeredConfigOptions): LoadedLayeredConfig {
  const warn = options.warn ?? ((msg: string) => console.error(`[codethon] warning: ${msg}`));
  const homeDir = options.homeDir ?? getCodeThonHome();
  const files = findLayeredConfigFiles(options.cwd, homeDir);
  let merged: unknown = {};
  for (const file of files) {
    let parsed: unknown;
    try {
      parsed = parseJsonc(fs.readFileSync(file, 'utf-8'));
    } catch (err) {
      warn(`skipping malformed config ${file} (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    if (!isRecord(parsed)) {
      warn(`skipping config ${file}: top level must be an object`);
      continue;
    }
    merged = mergeConfigs(merged, substituteValues(parsed, path.dirname(file), warn));
  }
  return { config: merged as LayeredConfig, sources: files };
}

/** compaction.bufferPercent → validated 5..50, else undefined. */
export function compactionBufferPercent(config: LayeredConfig): number | undefined {
  const v = config.compaction?.bufferPercent;
  return typeof v === 'number' && Number.isFinite(v) && v >= 5 && v <= 50 ? v : undefined;
}

/**
 * Output-token reserve for the context manager: bufferPercent of the
 * window when configured (clamped 500..20000), else the legacy fixed
 * fallback (4000 at current call sites).
 */
export function outputReserveForConfig(config: LayeredConfig, contextWindow: number, fallback = 4000): number {
  const pct = compactionBufferPercent(config);
  if (pct === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) return fallback;
  return Math.min(Math.max(Math.round((contextWindow * pct) / 100), 500), 20_000);
}

/**
 * theme → raw configured string (trimmed), else undefined. Name
 * validation (known palette / aliases / warn-and-fallback) lives in
 * ui/theme.resolveThemeName so this layer stays palette-agnostic.
 */
export function configuredThemeName(config: LayeredConfig): string | undefined {
  const v = config.theme;
  return typeof v === 'string' && v.trim() ? v.trim() : undefined;
}

/** toolOutput.maxChars → validated 200..200000, else undefined. */
export function toolOutputMaxChars(config: LayeredConfig): number | undefined {
  const v = config.toolOutput?.maxChars;
  return typeof v === 'number' && Number.isFinite(v) && v >= 200 && v <= 200_000 ? Math.round(v) : undefined;
}

import { spawn } from 'child_process';
import path from 'path';
import { sanitizeEnv, resolveBin } from './env';
import { isAllowedBinary, BLOCKED_PATTERNS } from '../security/policy';

/**
 * Format-on-edit (#129): config-defined formatters run after
 * write_file/edit_file. Formatter commands are argv arrays (never
 * shell strings) with `$FILE` substitution, executed through the same
 * structured-argv policy gates as `run_command` (binary allowlist +
 * blocked patterns), with two documented exceptions: our own built-in
 * formatter definitions' binaries are treated as allowed (fixed names
 * in this file; the user opts in by enabling formatters at all).
 * Disabled by default — no config means no formatter ever spawns.
 * First successful match wins; failures fall through to the next
 * candidate and surface as a note on the tool result, never an error.
 */

export interface FormatterDef {
  command?: string[];
  extensions?: string[];
  disabled?: boolean;
  environment?: Record<string, string>;
}

export type FormatterConfig = boolean | Record<string, FormatterDef>;

export interface ResolvedFormatter {
  name: string;
  command: string[];
  extensions: string[];
  environment: Record<string, string>;
  builtin: boolean;
}

const JS_EXTS = [
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.json',
  '.jsonc',
  '.md',
  '.mdx',
  '.html',
  '.css',
  '.scss',
];

export const BUILTIN_FORMATTERS: Record<string, { command: string[]; extensions: string[] }> = {
  prettier: { command: ['prettier', '--write', '$FILE'], extensions: JS_EXTS },
  biome: { command: ['biome', 'format', '--write', '$FILE'], extensions: JS_EXTS },
  ruff: { command: ['ruff', 'format', '$FILE'], extensions: ['.py', '.pyi'] },
  gofmt: { command: ['gofmt', '-w', '$FILE'], extensions: ['.go'] },
  rustfmt: { command: ['rustfmt', '$FILE'], extensions: ['.rs'] },
  shfmt: { command: ['shfmt', '-w', '$FILE'], extensions: ['.sh', '.bash'] },
  'clang-format': {
    command: ['clang-format', '-i', '$FILE'],
    extensions: ['.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.hxx'],
  },
};

const BUILTIN_BINS = new Set(Object.values(BUILTIN_FORMATTERS).map((d) => d.command[0]));

/**
 * Merge config over built-ins. `true` = built-ins only; an object
 * enables built-ins plus per-name overrides/new customs; `{name:
 * {disabled: true}}` removes a built-in. Order: built-ins (definition
 * order), then customs (config order) — first successful match wins.
 */
export function resolveFormatters(config: FormatterConfig | undefined): ResolvedFormatter[] {
  if (!config) return [];
  const merged = new Map<string, ResolvedFormatter>();
  for (const [name, def] of Object.entries(BUILTIN_FORMATTERS)) {
    merged.set(name, {
      name,
      command: [...def.command],
      extensions: [...def.extensions],
      environment: {},
      builtin: true,
    });
  }
  if (typeof config === 'object') {
    for (const [name, def] of Object.entries(config)) {
      if (def.disabled) {
        merged.delete(name);
        continue;
      }
      const existing = merged.get(name);
      merged.set(name, {
        name,
        command: def.command && def.command.length > 0 ? [...def.command] : (existing?.command ?? []),
        extensions: def.extensions && def.extensions.length > 0 ? [...def.extensions] : (existing?.extensions ?? []),
        environment: { ...existing?.environment, ...def.environment },
        builtin: existing?.builtin ?? false,
      });
    }
  }
  return [...merged.values()].filter((f) => f.command.length > 0 && f.extensions.length > 0);
}

/** Final-extension match, case-sensitive (upstream semantics). */
export function findFormatters(filePath: string, formatters: ResolvedFormatter[]): ResolvedFormatter[] {
  const ext = path.extname(filePath);
  if (!ext) return [];
  return formatters.filter((f) => f.extensions.includes(ext));
}

export interface FormatAttemptOutcome {
  ok: boolean;
  denied?: boolean;
  reason?: string;
}

function clampTimeout(v: number | undefined): number {
  if (!v || !Number.isFinite(v)) return 30_000;
  return Math.min(Math.max(Math.round(v), 1_000), 120_000);
}

async function runFormatterAttempt(
  def: ResolvedFormatter,
  filePath: string,
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<FormatAttemptOutcome> {
  const argv = def.command.map((a) => a.split('$FILE').join(filePath));
  const bin = argv[0];
  // Windows absolute paths end in .exe (process.execPath); the allowlist
  // names bare binaries, so normalize before checking.
  const baseBin = path.basename(bin).replace(/\.(exe|cmd|bat)$/i, '');
  const allowed = isAllowedBinary(baseBin) || BUILTIN_BINS.has(baseBin) || def.builtin;
  if (!allowed) {
    return { ok: false, denied: true, reason: `binary "${baseBin}" is not in the execution allowlist` };
  }
  const joined = argv.join(' ');
  if (BLOCKED_PATTERNS.some((re) => re.test(joined))) {
    return { ok: false, denied: true, reason: 'command matches a blocked pattern' };
  }
  const timeoutMs = clampTimeout(opts.timeoutMs);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: FormatAttemptOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    let child;
    try {
      child = spawn(resolveBin(bin), argv.slice(1), {
        cwd: opts.cwd,
        env: { ...sanitizeEnv(), ...def.environment },
        shell: false,
        signal: opts.signal,
      });
    } catch (err) {
      finish({ ok: false, reason: err instanceof Error ? err.message : String(err) });
      return;
    }
    let stderrTail = '';
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-2000);
    });
    child.stdout.on('data', () => {
      /* formatted output goes to the file, not the transcript */
    });
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      finish({ ok: false, reason: `timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      finish({
        ok: false,
        reason: code === 'ENOENT' ? `executable not found: ${bin}` : err.message || String(err),
      });
    });
    child.on('exit', (code) => {
      if (code === 0) finish({ ok: true });
      else
        finish({
          ok: false,
          reason: `exited ${code ?? 'null'}${stderrTail.trim() ? `: ${stderrTail.trim().split('\n')[0]}` : ''}`,
        });
    });
  });
}

export interface FormatOutcome {
  formattedBy?: string;
  note?: string;
}

/**
 * Try each matching formatter in order until one succeeds.
 * Never throws; failures accumulate into `note`.
 */
export async function formatFileAfterEdit(
  filePath: string,
  config: FormatterConfig | undefined,
  opts: { cwd: string; timeoutMs?: number; signal?: AbortSignal },
): Promise<FormatOutcome> {
  const resolved = resolveFormatters(config);
  if (resolved.length === 0) return {};
  if (path.basename(filePath) === '.env') return {};
  if (opts.signal?.aborted) return { note: 'formatter skipped (run cancelled)' };
  const candidates = findFormatters(filePath, resolved);
  if (candidates.length === 0) return {};
  const notes: string[] = [];
  for (const def of candidates) {
    const attempt = await runFormatterAttempt(def, filePath, opts);
    if (attempt.ok) {
      return { formattedBy: def.name, ...(notes.length ? { note: notes.join('; ') } : {}) };
    }
    notes.push(`${def.name}: ${attempt.denied ? 'denied by policy' : (attempt.reason ?? 'failed')}`);
    if (opts.signal?.aborted) break;
  }
  return { note: notes.join('; ') };
}

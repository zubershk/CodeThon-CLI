import { spawn } from 'child_process';
import fs from 'fs';
import path from 'path';
import { loadLayeredConfig } from './layered-config';
import { sanitizeEnv, resolveBin } from './env';
import { isAllowedBinary, BLOCKED_PATTERNS } from '../security/policy';

/**
 * Diagnostics tool support (#169, epic #159): config-defined checker
 * commands (layered `codethon.jsonc` `diagnostics` key) run through
 * the same structured-argv policy gates as format-on-edit (#129) —
 * binary allowlist + blocked patterns, sanitized env, timeout, abort —
 * and their output is mapped to structured issues. This is explicitly
 * NOT an LSP client: each shipped parser needs fixture tests, and
 * unrecognized output degrades to a raw tail note, never fabricated
 * structure.
 *
 * Default definition: when no user checks are configured and the
 * project has a tsconfig with a local TypeScript install (or a `tsc`
 * on PATH), `tsc --noEmit` runs whole-project with its output mapped
 * to issues and the report capped (default 100 issues).
 */

export interface StructuredIssue {
  file: string;
  line?: number;
  column?: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source: string;
}

export interface DiagnosticCheckDef {
  name?: string;
  command?: string[];
  extensions?: string[];
  parser?: string;
  environment?: Record<string, string>;
  timeoutMs?: number;
}

export interface DiagnosticsConfig {
  auto?: boolean;
  maxIssues?: number;
  checks?: DiagnosticCheckDef[];
}

export interface ResolvedDiagnosticCheck {
  name: string;
  command: string[];
  extensions: string[];
  parser: string;
  environment: Record<string, string>;
  timeoutMs?: number;
  builtin: boolean;
  cwd?: string;
}

export interface DiagnosticsRunResult {
  configured: boolean;
  auto: boolean;
  checksRun: string[];
  issues: StructuredIssue[];
  truncated?: boolean;
  notes: string[];
  rawTail?: string;
}

const TS_EXTS = ['.ts', '.tsx', '.mts', '.cts'];
const DEFAULT_MAX_ISSUES = 100;
const MAX_CAPTURE_CHARS = 256 * 1024;

type Warn = (msg: string) => void;
const defaultWarn: Warn = (msg) => console.error(`[codethon] warning: ${msg}`);

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function clampTimeout(v: number | undefined): number {
  if (!v || !Number.isFinite(v)) return 30_000;
  return Math.min(Math.max(Math.round(v), 1_000), 120_000);
}

function clampMaxIssues(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 && v <= 1000 ? Math.round(v) : DEFAULT_MAX_ISSUES;
}

/**
 * `diagnostics.auto`: auto-run after edits when exactly true, never when
 * exactly false. With no explicit flag, explicitly configured checks
 * (`diagnostics.checks`) count as the opt-in — configuring a checker and
 * then having to also flip a second flag is a footgun. Implicit checks
 * (tsconfig-detected tsc) stay opt-in via `auto: true`, because spawning
 * tsc after every edit is expensive on large repos.
 */
export function diagnosticsAuto(section: unknown): boolean {
  if (!isRecord(section)) return false;
  if (section.auto === false) return false;
  if (section.auto === true) return true;
  return Array.isArray(section.checks) && section.checks.length > 0;
}

/** Load the raw `diagnostics` section from layered config (never throws). */
export function loadDiagnosticsSection(cwd: string, warn: Warn = defaultWarn): unknown {
  try {
    return loadLayeredConfig({ cwd, warn }).config.diagnostics as unknown;
  } catch {
    return undefined;
  }
}

function normalizeExtensions(value: unknown, checkLabel: string, warn: Warn): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    warn(`diagnostics check ${checkLabel}: extensions must be an array (ignored)`);
    return [];
  }
  const out: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      warn(`diagnostics check ${checkLabel}: invalid extension ${JSON.stringify(entry)} (skipped)`);
      continue;
    }
    const ext = entry.trim().toLowerCase();
    out.push(ext.startsWith('.') ? ext : `.${ext}`);
  }
  return [...new Set(out)];
}

function normalizeEnvironment(value: unknown, checkLabel: string, warn: Warn): Record<string, string> {
  if (value === undefined) return {};
  if (!isRecord(value)) {
    warn(`diagnostics check ${checkLabel}: environment must be an object (ignored)`);
    return {};
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(value)) {
    if (typeof v === 'string') out[k] = v;
    else warn(`diagnostics check ${checkLabel}: environment.${k} must be a string (skipped)`);
  }
  return out;
}

/**
 * Validate the user-configured checks from a raw `diagnostics`
 * section. Invalid entries warn and are skipped; never throws.
 */
export function resolveUserChecks(section: unknown, warn: Warn = defaultWarn): ResolvedDiagnosticCheck[] {
  if (section === undefined) return [];
  if (!isRecord(section)) {
    warn('diagnostics config must be an object (no checks configured)');
    return [];
  }
  const rawChecks = section.checks;
  if (rawChecks === undefined) return [];
  if (!Array.isArray(rawChecks)) {
    warn('diagnostics.checks must be an array of check definitions (no checks configured)');
    return [];
  }
  const out: ResolvedDiagnosticCheck[] = [];
  rawChecks.forEach((entry, i) => {
    const label = `checks[${i}]`;
    if (!isRecord(entry)) {
      warn(`diagnostics ${label}: must be an object (skipped)`);
      return;
    }
    const command = entry.command;
    if (!Array.isArray(command) || command.length === 0 || !command.every((a) => typeof a === 'string' && a !== '')) {
      warn(`diagnostics ${label}: command must be a non-empty argv array of strings (skipped)`);
      return;
    }
    const baseName = path.basename(command[0]).replace(/\.(exe|cmd|bat)$/i, '');
    const name = typeof entry.name === 'string' && entry.name.trim() ? entry.name.trim() : baseName;
    out.push({
      name,
      command: [...command],
      extensions: normalizeExtensions(entry.extensions, label, warn),
      parser: typeof entry.parser === 'string' && entry.parser.trim() ? entry.parser.trim() : 'lines',
      environment: normalizeEnvironment(entry.environment, label, warn),
      timeoutMs: typeof entry.timeoutMs === 'number' ? entry.timeoutMs : undefined,
      builtin: false,
    });
  });
  return out;
}

/**
 * Default check: `tsc --noEmit` for the nearest tsconfig at or above
 * `cwd`, preferring the project's local TypeScript (run via node, so
 * it works identically on Windows) and falling back to a `tsc` binary.
 */
export function findDefaultTscCheck(cwd: string): ResolvedDiagnosticCheck | undefined {
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 32; depth++) {
    const tsconfig = path.join(dir, 'tsconfig.json');
    if (fs.existsSync(tsconfig)) {
      const localTsc = path.join(dir, 'node_modules', 'typescript', 'bin', 'tsc');
      const command = fs.existsSync(localTsc)
        ? [process.execPath, localTsc, '--noEmit', '-p', dir]
        : ['tsc', '--noEmit', '-p', dir];
      return {
        name: 'tsc',
        command,
        extensions: [...TS_EXTS],
        parser: 'tsc',
        environment: {},
        builtin: true,
        cwd: dir,
      };
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

const TSC_POSITIONED = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;

/** Map `tsc --noEmit` output lines to structured issues. Position-less lines are skipped (no fabricated file). */
export function parseTscOutput(text: string, source: string): StructuredIssue[] {
  const issues: StructuredIssue[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = TSC_POSITIONED.exec(line.trim());
    if (m) {
      issues.push({
        file: m[1].trim(),
        line: Number(m[2]),
        column: Number(m[3]),
        severity: m[4] as StructuredIssue['severity'],
        message: `${m[5]}: ${m[6]}`,
        source,
      });
      continue;
    }
    // Position-less tsc lines (`error TS1234: …`) are skipped: the
    // structured shape requires a file, and we never fabricate one.
  }
  return issues;
}

const LINES_WITH_COLUMN = /^(.+?):(\d+):(\d+):\s*(error|warning|info|hint)\s*:\s*(.*)$/i;
const LINES_WITH_LINE = /^(.+?):(\d+):\s*(error|warning|info|hint)\s*:\s*(.*)$/i;
const LINES_PAREN = /^(.+?)\((\d+)(?:,(\d+))?\):\s*(error|warning|info|hint)\b\s*:?\s*(.*)$/i;

/** Generic `path:line:col: severity: message` mapping for config-defined checkers. */
export function parseDiagnosticLines(text: string, source: string): StructuredIssue[] {
  const issues: StructuredIssue[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let m = LINES_WITH_COLUMN.exec(line);
    if (m) {
      issues.push({
        file: m[1].trim(),
        line: Number(m[2]),
        column: Number(m[3]),
        severity: m[4].toLowerCase() as StructuredIssue['severity'],
        message: m[5],
        source,
      });
      continue;
    }
    m = LINES_PAREN.exec(line);
    if (m) {
      issues.push({
        file: m[1].trim(),
        line: Number(m[2]),
        ...(m[3] ? { column: Number(m[3]) } : {}),
        severity: m[4].toLowerCase() as StructuredIssue['severity'],
        message: m[5],
        source,
      });
      continue;
    }
    m = LINES_WITH_LINE.exec(line);
    if (m) {
      issues.push({
        file: m[1].trim(),
        line: Number(m[2]),
        severity: m[3].toLowerCase() as StructuredIssue['severity'],
        message: m[4],
        source,
      });
    }
  }
  return issues;
}

export interface ParseOutcome {
  issues: StructuredIssue[];
  recognized: boolean;
}

/** Dispatch on parser name. Unknown parsers recognize nothing (caller falls back to raw tail). */
export function parseDiagnosticsOutput(text: string, parser: string, source: string): ParseOutcome {
  if (!text.trim()) return { issues: [], recognized: true };
  if (parser === 'tsc') {
    const issues = parseTscOutput(text, source);
    return { issues, recognized: issues.length > 0 };
  }
  if (parser === 'lines') {
    const issues = parseDiagnosticLines(text, source);
    return { issues, recognized: issues.length > 0 };
  }
  return { issues: [], recognized: false };
}

interface CheckOutcome {
  completed: boolean;
  issues: StructuredIssue[];
  note?: string;
  rawTail?: string;
}

async function runOneCheck(
  check: ResolvedDiagnosticCheck,
  opts: { cwd: string; filePath?: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<CheckOutcome> {
  if (opts.signal?.aborted) return { completed: false, issues: [], note: `${check.name}: cancelled` };
  const fileArg = opts.filePath ?? '';
  const argv = check.command.map((a) => a.split('$FILE').join(fileArg));
  const bin = argv[0];
  const baseBin = path.basename(bin).replace(/\.(exe|cmd|bat)$/i, '');
  if (!(isAllowedBinary(baseBin) || check.builtin)) {
    return {
      completed: false,
      issues: [],
      note: `${check.name}: denied by policy (binary "${baseBin}" is not in the execution allowlist)`,
    };
  }
  if (BLOCKED_PATTERNS.some((re) => re.test(argv.join(' ')))) {
    return { completed: false, issues: [], note: `${check.name}: denied by policy (blocked pattern)` };
  }

  const timeoutMs = clampTimeout(check.timeoutMs ?? opts.timeoutMs);
  const resolvedBin = resolveBin(bin);
  const needsShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolvedBin);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (outcome: CheckOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    let child;
    try {
      child = spawn(resolvedBin, argv.slice(1), {
        cwd: check.cwd ?? opts.cwd,
        env: { ...sanitizeEnv(), ...check.environment },
        shell: needsShell,
        signal: opts.signal,
      });
    } catch (err) {
      finish({
        completed: false,
        issues: [],
        note: `${check.name}: failed to start (${err instanceof Error ? err.message : String(err)})`,
      });
      return;
    }
    let captured = '';
    const onData = (chunk: Buffer | string) => {
      if (captured.length < MAX_CAPTURE_CHARS) captured += String(chunk);
    };
    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {
        /* already gone */
      }
      finish({ completed: false, issues: [], note: `${check.name}: timed out after ${timeoutMs}ms` });
    }, timeoutMs);
    timer.unref?.();
    child.on('error', (err) => {
      const code = (err as NodeJS.ErrnoException).code;
      const aborted = opts.signal?.aborted || (err as Error).name === 'AbortError';
      finish({
        completed: false,
        issues: [],
        note: aborted
          ? `${check.name}: cancelled`
          : code === 'ENOENT'
            ? `${check.name}: executable not found: ${bin}`
            : `${check.name}: ${err.message || String(err)}`,
      });
    });
    child.on('exit', (code) => {
      const parsed = parseDiagnosticsOutput(captured, check.parser, check.name);
      if (parsed.issues.length > 0) {
        finish({ completed: true, issues: parsed.issues });
      } else if (captured.trim()) {
        finish({
          completed: true,
          issues: [],
          rawTail: captured.trim().slice(-1000),
          ...(code === 0
            ? {}
            : { note: `${check.name}: exited ${code ?? 'null'} (output not recognized by "${check.parser}" parser)` }),
        });
      } else if (code === 0) {
        finish({ completed: true, issues: [] });
      } else {
        finish({ completed: true, issues: [], note: `${check.name}: exited ${code ?? 'null'} with no output` });
      }
    });
  });
}

export interface RunDiagnosticsOptions {
  cwd: string;
  /** Restrict to checks matching this file's extension (built-in tsc applies to TS files). */
  filePath?: string;
  /** Raw `diagnostics` config section; when undefined, loaded from layered config for `cwd`. */
  config?: unknown;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxIssues?: number;
  warn?: Warn;
}

/**
 * Run the effective diagnostics checks. Never throws. "Configured"
 * means user checks exist or the default tsc check applies; filters
 * by extension when `filePath` is given. Issues are capped
 * (`truncated` when the cap cuts the list).
 */
export async function runDiagnostics(opts: RunDiagnosticsOptions): Promise<DiagnosticsRunResult> {
  const warn = opts.warn ?? defaultWarn;
  const section = opts.config !== undefined ? opts.config : loadDiagnosticsSection(opts.cwd, warn);
  const auto = diagnosticsAuto(section);
  const maxIssues =
    opts.maxIssues !== undefined
      ? clampMaxIssues(opts.maxIssues)
      : isRecord(section)
        ? clampMaxIssues(section.maxIssues)
        : DEFAULT_MAX_ISSUES;

  const userChecks = resolveUserChecks(section, warn);
  const defaultCheck = userChecks.length === 0 ? findDefaultTscCheck(opts.cwd) : undefined;
  const checks = userChecks.length > 0 ? userChecks : defaultCheck ? [defaultCheck] : [];

  if (checks.length === 0) {
    return {
      configured: false,
      auto,
      checksRun: [],
      issues: [],
      notes: [
        'diagnostics not configured: set diagnostics.checks in codethon.jsonc, or use a project with a tsconfig and a local TypeScript install',
      ],
    };
  }

  const ext = opts.filePath ? path.extname(opts.filePath).toLowerCase() : undefined;
  const applicable = ext ? checks.filter((c) => c.extensions.length === 0 || c.extensions.includes(ext)) : checks;

  const result: DiagnosticsRunResult = {
    configured: true,
    auto,
    checksRun: [],
    issues: [],
    notes: [],
  };
  if (opts.signal?.aborted) {
    result.notes.push('diagnostics cancelled');
    return result;
  }
  if (applicable.length === 0) {
    result.notes.push(`no diagnostics checks match ${path.basename(opts.filePath ?? '')}`);
    return result;
  }

  for (const check of applicable) {
    if (opts.signal?.aborted) {
      result.notes.push('diagnostics cancelled');
      break;
    }
    const outcome = await runOneCheck(check, {
      cwd: opts.cwd,
      filePath: opts.filePath,
      signal: opts.signal,
      timeoutMs: opts.timeoutMs,
    });
    if (outcome.completed) result.checksRun.push(check.name);
    if (outcome.note) result.notes.push(outcome.note);
    if (outcome.rawTail && result.rawTail === undefined) result.rawTail = outcome.rawTail;
    for (const issue of outcome.issues) {
      if (result.issues.length < maxIssues) result.issues.push(issue);
      else result.truncated = true;
    }
  }
  return result;
}

/** One-line summary for auto-run suffixes: `src/a.ts:3:5 error TS2322: …`. */
export function formatIssueSummary(issue: StructuredIssue): string {
  const loc = issue.file + (issue.line ? `:${issue.line}` : '') + (issue.column ? `:${issue.column}` : '');
  const msg = issue.message.length > 80 ? `${issue.message.slice(0, 77)}...` : issue.message;
  return `${loc} ${issue.severity}: ${msg}`;
}

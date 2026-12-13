import { format } from 'util';

export type OutputMode = 'text' | 'json';

export interface ParsedOutputFlag {
  mode: OutputMode;
  invalidValue?: string;
}

/**
 * Scan user args (process.argv.slice(2)) for the global -o/--output flag.
 * Commander accepts the global option before or after the subcommand, so
 * scan the whole list — except everything after a `run` command, whose
 * arguments belong to the wrapped command (`ct run ls -o` is not ours),
 * and after a literal `--`.
 */
export function parseOutputFlag(args: string[]): ParsedOutputFlag {
  let value: string | undefined;
  let seenPositional = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') break;
    if (!seenPositional && arg === 'run') break;
    if (arg === '-o' || arg === '--output') {
      value = args[i + 1];
      i++;
      continue;
    }
    if (arg.startsWith('--output=')) {
      value = arg.slice('--output='.length);
      continue;
    }
    if (arg.startsWith('-o') && arg.length > 2 && !arg.startsWith('--')) {
      value = arg.slice(2);
      continue;
    }
    if (!arg.startsWith('-')) seenPositional = true;
  }
  if (value === undefined) return { mode: 'text' };
  if (value === 'json' || value === 'text') return { mode: value };
  return { mode: 'text', invalidValue: value };
}

/**
 * Scan user args for the global -p/--print flag (#106), with the same
 * boundaries as parseOutputFlag: nothing after a literal `--`, and
 * nothing after a `run` command (whose args belong to the wrapped
 * command, e.g. `ct run ls -p`).
 */
export function hasPrintFlag(args: string[]): boolean {
  let seenPositional = false;
  for (const arg of args) {
    if (arg === '--') break;
    if (!seenPositional && arg === 'run') break;
    if (arg === '-p' || arg === '--print') return true;
    if (!arg.startsWith('-')) seenPositional = true;
  }
  return false;
}

/**
 * Run `fn` with everything written to stdout (console.*, logger,
 * process.stdout.write) redirected to stderr, restoring stdout afterwards.
 * Used in --output json mode so stdout carries exactly one JSON document:
 * the result printed by the caller after this resolves.
 */
export async function withHumanOutputToStderr<T>(fn: () => Promise<T>): Promise<T> {
  const originalWrite = process.stdout.write;
  (process.stdout as { write: unknown }).write = (chunk: unknown, encoding?: unknown, callback?: unknown) => {
    let cb = callback;
    let enc = encoding;
    if (typeof enc === 'function') {
      cb = enc;
      enc = undefined;
    }
    return process.stderr.write(chunk as string, enc as BufferEncoding, cb as () => void);
  };
  // Node's global console captures its stream write at startup, so patching
  // process.stdout.write alone misses console.log (used by the logger and
  // most handlers). Redirect the stdout-bound console methods explicitly;
  // console.warn/error already go to stderr natively.
  const toStderr = (...args: unknown[]) => {
    process.stderr.write(`${format(...(args as Parameters<typeof format>))}\n`);
  };
  const originalLog = console.log;
  const originalInfo = console.info;
  const originalDebug = console.debug;
  console.log = toStderr;
  console.info = toStderr;
  console.debug = toStderr;
  try {
    return await fn();
  } finally {
    (process.stdout as { write: unknown }).write = originalWrite;
    console.log = originalLog;
    console.info = originalInfo;
    console.debug = originalDebug;
  }
}

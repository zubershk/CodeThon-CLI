import fs from 'fs';
import path from 'path';

export interface FileMentionOptions {
  /** Skip files larger than this (default 64 KiB). */
  maxFileBytes?: number;
  /** Stop expanding once total injected content exceeds this (default 48 KiB). */
  maxTotalBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 64 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 48 * 1024;
// @token at start-of-string or after whitespace; token chars exclude whitespace/@.
const MENTION_RE = /(^|\s)@([^\s@]+)/g;
const TRAILING_PUNCT_RE = /[.,!?;:'")\]}]+$/;

/**
 * Expand `@path/to/file` mentions in a prompt into inline file blocks:
 * `@src/a.ts` -> `<file path="src/a.ts">\n...\n</file>`.
 *
 * Safety rules (all silent no-ops leave the token untouched):
 * - only existing regular files strictly inside `cwd` (no `../` escapes,
 *   no absolute paths outside the project);
 * - binary files (NUL in the first 8 KiB) and oversized files are skipped;
 * - @agent preset mentions and other non-file tokens are left as-is;
 * - total injected bytes are capped.
 */
export function expandFileMentions(text: string, cwd: string, opts: FileMentionOptions = {}): string {
  if (!text.includes('@')) return text;
  const maxFile = opts.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxTotal = opts.maxTotalBytes ?? DEFAULT_MAX_TOTAL_BYTES;
  const root = path.resolve(cwd);
  let injected = 0;

  return text.replace(MENTION_RE, (whole, lead: string, rawToken: string) => {
    const token = rawToken.replace(TRAILING_PUNCT_RE, '');
    if (!token) return whole;
    const resolved = path.resolve(root, token);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) return whole;
    try {
      const stat = fs.statSync(resolved);
      if (!stat.isFile() || stat.size > maxFile || injected + stat.size > maxTotal) return whole;
      const buffer = fs.readFileSync(resolved);
      if (buffer.subarray(0, 8192).includes(0)) return whole;
      injected += buffer.length;
      const rel = path.relative(root, resolved).split(path.sep).join('/');
      const trailing = rawToken.slice(token.length);
      return `${lead}<file path="${rel}">\n${buffer.toString('utf-8')}\n</file>${trailing}`;
    } catch {
      return whole;
    }
  });
}

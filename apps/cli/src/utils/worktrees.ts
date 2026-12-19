import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { sanitizeEnv } from './env';

/**
 * Git worktree operations shared by the agent tools (cil/tools.ts) and
 * the `ct worktree` CLI command. Sibling-path convention:
 * <project>-<name>; names are validated single path segments.
 */

export interface WorktreeInfo {
  path: string;
  head?: string;
  branch?: string;
}

/**
 * Canonical absolute path for worktree comparisons: git reports real
 * paths (/private/var on macOS, long names vs 8.3 shorts on Windows).
 * Nonexistent paths pass through unchanged (win32 resolve() would
 * invent a drive prefix for synthetic input).
 */
export function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Path equivalence: inode identity first (immune to symlink / 8.3 /
 * case differences), then resolved-string comparison (case-insensitive
 * on win32 only).
 */
export function samePath(a: string, b: string): boolean {
  try {
    const sa = fs.statSync(a);
    const sb = fs.statSync(b);
    if (sa.dev === sb.dev && sa.ino !== 0 && sa.ino === sb.ino) return true;
  } catch {
    /* fall through to string comparison */
  }
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

/** Parse `git worktree list --porcelain` output. Pure. */
export function parseWorktreeList(porcelain: string): WorktreeInfo[] {
  const out: WorktreeInfo[] = [];
  let current: WorktreeInfo | null = null;
  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = { path: canonicalPath(line.slice('worktree '.length).trim()) };
      out.push(current);
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length).trim();
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length).trim().replace('refs/heads/', '');
    } else if (line === '') {
      current = null;
    }
  }
  return out;
}

/** Worktree/branch names: safe single path segment, no traversal. */
export function isValidWorktreeName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name);
}

/** Sibling-path convention: <project>-<name> next to the project root. */
export function worktreePathFor(projectRoot: string, name: string): string {
  return path.join(path.dirname(projectRoot), `${path.basename(projectRoot)}-${name}`);
}

function gitWorktreeRun(projectRoot: string, args: string[]): { code: number; stdout: string; stderr: string } {
  const result = spawnSync('git', args, {
    cwd: projectRoot,
    encoding: 'utf-8',
    timeout: 60_000,
    env: sanitizeEnv(),
    windowsHide: true,
  });
  return {
    code: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? result.error.message : ''),
  };
}

/** Registered worktrees, or null when git fails (not a repository). */
export function listWorktrees(projectRoot: string): WorktreeInfo[] | null {
  const result = gitWorktreeRun(projectRoot, ['worktree', 'list', '--porcelain']);
  if (result.code !== 0) return null;
  return parseWorktreeList(result.stdout);
}

export type WorktreeOpResult =
  | { ok: true; name?: string; path: string; branch?: string; removed?: string; from?: string }
  | { ok: false; error: string };

/**
 * Create a worktree on a new branch (or attach an existing one). With
 * `from`, the new branch starts at that ref (branch/tag/commit); an
 * existing branch + `from` is refused because attaching would silently
 * ignore the base.
 */
export function createWorktree(projectRoot: string, name: string, options: { from?: string } = {}): WorktreeOpResult {
  if (!isValidWorktreeName(name)) {
    return {
      ok: false,
      error: `invalid worktree name "${name}": use letters, digits, ._- (no separators, no leading dash)`,
    };
  }
  const wtPath = worktreePathFor(projectRoot, name);
  if (fs.existsSync(wtPath)) {
    return { ok: false, error: `worktree path already exists: ${wtPath}` };
  }
  const from = options.from?.trim();
  if (from) {
    // A leading dash would be parsed as a git option, not a ref.
    if (from.startsWith('-')) return { ok: false, error: `invalid base ref "${from}"` };
    const refOk = gitWorktreeRun(projectRoot, ['rev-parse', '--verify', '--quiet', `${from}^{commit}`]).code === 0;
    if (!refOk) return { ok: false, error: `unknown base ref "${from}"` };
  }
  const branchExists =
    gitWorktreeRun(projectRoot, ['rev-parse', '--verify', '--quiet', `refs/heads/${name}`]).code === 0;
  if (branchExists && from) {
    return {
      ok: false,
      error: `branch "${name}" already exists; --from only applies to new branches (attaching would ignore it)`,
    };
  }
  const args = branchExists
    ? ['worktree', 'add', wtPath, name]
    : from
      ? ['worktree', 'add', '-b', name, wtPath, from]
      : ['worktree', 'add', '-b', name, wtPath];
  const result = gitWorktreeRun(projectRoot, args);
  if (result.code !== 0) {
    return { ok: false, error: `git worktree add failed: ${result.stderr.trim() || result.stdout.trim()}` };
  }
  return { ok: true, name, path: wtPath, branch: name, ...(from ? { from } : {}) };
}

/** Remove a worktree by name or path; refuses the main one. */
export function removeWorktree(
  projectRoot: string,
  options: { name?: string; path?: string; force?: boolean },
): WorktreeOpResult {
  const worktrees = listWorktrees(projectRoot);
  if (!worktrees) return { ok: false, error: 'git worktree list failed (not a git repository?)' };
  let targetPath = options.path ?? '';
  if (!targetPath && options.name) {
    const base = path.basename(projectRoot);
    const found =
      worktrees.find((w) => w.branch === options.name) ??
      worktrees.find((w) => path.basename(w.path) === `${base}-${options.name}`);
    if (found) targetPath = found.path;
  }
  if (!targetPath) {
    return { ok: false, error: `unknown worktree: ${options.name ?? options.path ?? '(none given)'}` };
  }
  const mainWorktree = worktrees[0];
  if (samePath(targetPath, projectRoot) || (mainWorktree && samePath(targetPath, mainWorktree.path))) {
    return { ok: false, error: 'cannot remove the main worktree' };
  }
  const args = ['worktree', 'remove'];
  if (options.force) args.push('--force');
  args.push(targetPath);
  const result = gitWorktreeRun(projectRoot, args);
  if (result.code !== 0) {
    return { ok: false, error: `git worktree remove failed: ${result.stderr.trim() || result.stdout.trim()}` };
  }
  return { ok: true, path: targetPath, removed: targetPath };
}

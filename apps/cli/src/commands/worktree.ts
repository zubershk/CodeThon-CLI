import type { CommandResult } from '@codethon/shared-types';
import { createWorktree, listWorktrees, removeWorktree } from '../utils/worktrees';

/**
 * `ct worktree [list|create|remove] [name]`: the agent's worktree tools
 * from the shell (parallel agents, isolated experiments). Shared ops in
 * utils/worktrees back both surfaces.
 */
export function worktreeCommand(
  action?: string,
  name?: string,
  options: { force?: boolean; root?: string; from?: string } = {},
): CommandResult {
  const normalized = (action ?? 'list').trim().toLowerCase();
  const projectRoot = options.root ?? process.cwd();

  if (normalized === 'list') {
    const worktrees = listWorktrees(projectRoot);
    if (!worktrees) return { success: false, message: 'Not a git repository (or git unavailable).' };
    const lines = worktrees.map(
      (w) => `${(w.branch ?? '(detached)').padEnd(24)} ${w.path}${w.head ? `  ${w.head.slice(0, 8)}` : ''}`,
    );
    return { success: true, message: lines.join('\n'), data: { worktrees } };
  }

  if (normalized === 'create') {
    if (!name) return { success: false, message: 'Usage: ct worktree create <name> [--from <ref>]' };
    const result = createWorktree(projectRoot, name, { from: options.from });
    return result.ok
      ? {
          success: true,
          message: `Created worktree ${name} at ${result.path} (branch ${result.branch}${result.from ? ` from ${result.from}` : ''})`,
          data: { name, path: result.path, branch: result.branch, ...(result.from ? { from: result.from } : {}) },
        }
      : { success: false, message: result.error };
  }

  if (normalized === 'remove') {
    if (!name) return { success: false, message: 'Usage: ct worktree remove <name> [--force]' };
    const result = removeWorktree(projectRoot, { name, force: options.force === true });
    return result.ok
      ? { success: true, message: `Removed worktree ${name} (${result.removed})`, data: { removed: result.removed } }
      : { success: false, message: result.error };
  }

  return { success: false, message: `Usage: ct worktree [list|create|remove] [name] (got "${action}")` };
}

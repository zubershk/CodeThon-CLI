import type { CommandResult } from '@codethon/shared-types';
import { createWorktree, listWorktrees, removeWorktree } from '../utils/worktrees';
import { resolvePicker, type Picker } from '../utils/picker';

/**
 * `ct worktree [list|create|remove] [name]`: the agent's worktree tools
 * from the shell (parallel agents, isolated experiments). Shared ops in
 * utils/worktrees back both surfaces. `remove` without a name picks
 * interactively in a real terminal.
 */
export async function worktreeCommand(
  action?: string,
  name?: string,
  options: { force?: boolean; root?: string; from?: string; select?: Picker } = {},
): Promise<CommandResult> {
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
    let target = name;
    if (!target) {
      const worktrees = listWorktrees(projectRoot);
      if (!worktrees) return { success: false, message: 'Not a git repository (or git unavailable).' };
      const removable = worktrees.slice(1); // never the main worktree
      if (removable.length === 0) {
        return { success: false, message: 'No worktrees to remove (only the main one exists).' };
      }
      const picker = resolvePicker(options.select);
      if (!picker) return { success: false, message: 'Usage: ct worktree remove <name> [--force]' };
      const picked = await picker(
        'Remove which worktree?',
        removable.map((w) => ({
          name: `${(w.branch ?? '(detached)').padEnd(24)} ${w.path}`,
          value: w.path,
        })),
      );
      if (!picked) return { success: false, message: 'Cancelled.' };
      target = picked;
    }
    const isPath = /[\\/]/.test(target);
    const result = removeWorktree(projectRoot, {
      ...(isPath ? { path: target } : { name: target }),
      force: options.force === true,
    });
    return result.ok
      ? { success: true, message: `Removed worktree ${target} (${result.removed})`, data: { removed: result.removed } }
      : { success: false, message: result.error };
  }

  return { success: false, message: `Usage: ct worktree [list|create|remove] [name] (got "${action}")` };
}

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { worktreeCommand } from '../src/commands/worktree';
import { createWorktree, listWorktrees, removeWorktree, samePath } from '../src/utils/worktrees';

/**
 * `ct worktree` CLI (#new): the worktree operations the agent already has
 * as tools, now usable from the shell. Shared ops live in utils/worktrees
 * and back both surfaces.
 */

let tmp: string;
let repo: string;

function git(args: string[], cwd: string = repo): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-wtcmd-'));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n', 'utf-8');
  git(['add', '.']);
  git(['commit', '-m', 'seed']);
}, 60_000);

afterAll(() => {
  for (const name of ['w1', 'w2']) {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', path.join(tmp, `repo-${name}`)], { cwd: repo });
    } catch {
      /* already gone */
    }
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('shared worktree ops (#new)', () => {
  it('listWorktrees includes the main worktree', () => {
    const list = listWorktrees(repo);
    expect(list).not.toBeNull();
    // Git reports real paths (/private/var on macOS, long names on Windows).
    expect(list!.some((w) => samePath(w.path, repo))).toBe(true);
  }, 60_000);

  it('createWorktree creates a sibling worktree on a new branch; duplicates fail', () => {
    const created = createWorktree(repo, 'w1');
    expect(created).toMatchObject({ ok: true, branch: 'w1' });
    expect(fs.existsSync(path.join(tmp, 'repo-w1'))).toBe(true);
    const duplicate = createWorktree(repo, 'w1');
    expect(duplicate).toMatchObject({ ok: false });
    expect(!duplicate.ok && duplicate.error).toMatch(/exists/i);
  }, 60_000);

  it('createWorktree rejects invalid names', () => {
    const bad = createWorktree(repo, '../evil');
    expect(bad).toMatchObject({ ok: false });
    expect(!bad.ok && bad.error).toMatch(/invalid/i);
  });

  it('createWorktree branches from a base ref with from', () => {
    git(['checkout', '-b', 'feature']);
    fs.writeFileSync(path.join(repo, 'feature.txt'), 'feature\n', 'utf-8');
    git(['add', '.']);
    git(['commit', '-m', 'feature']);
    const featureHead = git(['rev-parse', 'HEAD']).trim();
    git(['checkout', 'main']);

    const created = createWorktree(repo, 'w3', { from: 'feature' });
    expect(created).toMatchObject({ ok: true, branch: 'w3', from: 'feature' });
    const wtHead = git(['rev-parse', 'HEAD'], path.join(tmp, 'repo-w3')).trim();
    expect(wtHead).toBe(featureHead);
    expect(fs.existsSync(path.join(tmp, 'repo-w3', 'feature.txt'))).toBe(true);
    removeWorktree(repo, { name: 'w3' });
  }, 60_000);

  it('createWorktree rejects an unknown base ref and option-looking refs', () => {
    const missing = createWorktree(repo, 'w3', { from: 'no-such-ref' });
    expect(missing).toMatchObject({ ok: false });
    expect(!missing.ok && missing.error).toMatch(/unknown base/i);
    const dodgy = createWorktree(repo, 'w3', { from: '-force' });
    expect(dodgy).toMatchObject({ ok: false });
    expect(!dodgy.ok && dodgy.error).toMatch(/invalid base/i);
    expect(fs.existsSync(path.join(tmp, 'repo-w3'))).toBe(false);
  }, 60_000);

  it('createWorktree refuses from when the branch already exists (attach would ignore it)', () => {
    const created = createWorktree(repo, 'w4');
    expect(created.ok).toBe(true);
    const conflicted = createWorktree(repo, 'w4', { from: 'main' });
    expect(conflicted).toMatchObject({ ok: false });
    expect(!conflicted.ok && conflicted.error).toMatch(/already exists/i);
    removeWorktree(repo, { name: 'w4' });
  }, 60_000);

  it('removeWorktree refuses the main worktree and removes a named one', () => {
    const main = removeWorktree(repo, { path: repo });
    expect(main).toMatchObject({ ok: false });
    expect(!main.ok && main.error).toMatch(/main worktree/i);

    const removed = removeWorktree(repo, { name: 'w1' });
    expect(removed).toMatchObject({ ok: true });
    expect(fs.existsSync(path.join(tmp, 'repo-w1'))).toBe(false);
  }, 60_000);

  it('removeWorktree reports an unknown name', () => {
    const unknown = removeWorktree(repo, { name: 'nope' });
    expect(unknown).toMatchObject({ ok: false });
    expect(!unknown.ok && unknown.error).toMatch(/unknown/i);
  });
});

describe('ct worktree command (#new)', () => {
  it('list prints every worktree path and carries structured data', async () => {
    const result = await worktreeCommand('list', undefined, { root: repo });
    expect(result.success).toBe(true);
    expect(result.message).toContain('repo');
    const worktrees = result.data?.worktrees as Array<{ path: string }>;
    expect(Array.isArray(worktrees)).toBe(true);
    expect(worktrees.some((w) => samePath(w.path, repo))).toBe(true);
  });

  it('create and remove print their outcome', async () => {
    const created = await worktreeCommand('create', 'w2', { root: repo });
    expect(created.success).toBe(true);
    expect(created.message).toContain('w2');
    const removed = await worktreeCommand('remove', 'w2', { root: repo });
    expect(removed.success).toBe(true);
    expect(removed.message).toContain('w2');
  }, 60_000);

  it('create --from branches from the base and reports it in message and data', async () => {
    git(['checkout', '-b', 'feature-cli']);
    fs.writeFileSync(path.join(repo, 'cli.txt'), 'cli\n', 'utf-8');
    git(['add', '.']);
    git(['commit', '-m', 'cli']);
    git(['checkout', 'main']);
    const result = await worktreeCommand('create', 'w5', { root: repo, from: 'feature-cli' });
    expect(result.success).toBe(true);
    expect(result.message).toContain('feature-cli');
    expect(result.data).toMatchObject({ name: 'w5', branch: 'w5', from: 'feature-cli' });
    expect(fs.existsSync(path.join(tmp, 'repo-w5', 'cli.txt'))).toBe(true);
    await worktreeCommand('remove', 'w5', { root: repo });
  }, 60_000);

  it('remove without a name asks the picker (main worktree excluded) and removes the choice', async () => {
    const created = await worktreeCommand('create', 'w6', { root: repo });
    expect(created.success).toBe(true);
    let offered: string[] = [];
    const removed = await worktreeCommand('remove', undefined, {
      root: repo,
      select: async (_message, choices) => {
        offered = choices.map((c) => c.value);
        return choices.find((c) => c.value.includes('repo-w6'))?.value;
      },
    });
    expect(removed.success).toBe(true);
    expect(removed.message).toContain('w6');
    expect(offered.some((p) => p.includes('repo-w6'))).toBe(true);
    expect(offered.some((p) => samePath(p, repo))).toBe(false);
    expect(fs.existsSync(path.join(tmp, 'repo-w6'))).toBe(false);
  }, 60_000);

  it('unknown actions and invalid names are usage errors', async () => {
    const bogus = await worktreeCommand('bogus', undefined, { root: repo });
    expect(bogus.success).toBe(false);
    expect(bogus.message).toMatch(/list|create|remove/);
    const invalid = await worktreeCommand('create', '../evil', { root: repo });
    expect(invalid.success).toBe(false);
    expect(invalid.message).toMatch(/invalid/i);
  });
});

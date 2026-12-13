import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  canonicalProjectKey,
  getCurrentProjectId,
  getRepoRoot,
  getSessionProjectId,
  listRecentRepos,
  setCurrentProjectId,
  setSessionProjectId,
} from '../src/utils/config';

const suiteHome = process.env.CODETHON_HOME;
const suiteCwd = process.cwd();
const tempDirs: string[] = [];

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-identity-home-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  return home;
}

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRepoDir(prefix = 'codethon-identity-repo-'): string {
  const dir = makeDir(prefix);
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

afterEach(() => {
  process.chdir(suiteCwd);
  if (suiteHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = suiteHome;
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('canonicalProjectKey (#70)', () => {
  it('resolves subdirectories and relative spellings to the worktree root', () => {
    makeHome();
    const repo = makeRepoDir();
    const sub = path.join(repo, 'a', 'b');
    fs.mkdirSync(sub, { recursive: true });

    setSessionProjectId('p-sub', repo);

    expect(getSessionProjectId(sub)).toBe('p-sub');
    expect(getSessionProjectId(path.join(repo, '.', 'a', '..', 'a', 'b'))).toBe('p-sub');
    expect(getSessionProjectId(repo + path.sep)).toBe('p-sub');
    expect(getRepoRoot(sub)).toBe(fs.realpathSync(repo));
    expect(canonicalProjectKey(sub)).toBe(fs.realpathSync(repo));
  });

  it('resolves a symlinked spelling of the repo to the same key', (ctx) => {
    makeHome();
    const base = makeDir('codethon-identity-link-');
    const real = path.join(base, 'real');
    fs.mkdirSync(path.join(real, '.git'), { recursive: true });
    const link = path.join(base, 'link');
    try {
      fs.symlinkSync(real, link, process.platform === 'win32' ? 'junction' : 'dir');
    } catch {
      // Symlink creation needs privileges on some Windows setups; skip there.
      if (typeof ctx?.skip === 'function') ctx.skip();
      return;
    }
    try {
      setSessionProjectId('p-sym', real);
      expect(getSessionProjectId(link)).toBe('p-sym');
      expect(canonicalProjectKey(link)).toBe(canonicalProjectKey(real));
    } finally {
      try {
        fs.unlinkSync(link);
      } catch {
        /* ignore */
      }
    }
  });

  it('keys a linked worktree (.git file) to the worktree directory', () => {
    makeHome();
    const main = makeRepoDir('codethon-identity-main-');
    const wt = makeDir('codethon-identity-wt-');
    fs.writeFileSync(path.join(wt, '.git'), 'gitdir: /somewhere/.git/worktrees/wt\n', 'utf-8');
    const wtSub = path.join(wt, 'src', 'deep');
    fs.mkdirSync(wtSub, { recursive: true });

    setSessionProjectId('p-wt', wt);

    expect(getSessionProjectId(wtSub)).toBe('p-wt');
    expect(canonicalProjectKey(wtSub)).toBe(fs.realpathSync(wt));
    expect(canonicalProjectKey(main)).toBe(fs.realpathSync(main));
    expect(canonicalProjectKey(wt)).not.toBe(canonicalProjectKey(main));
  });

  it('uses a deterministic persisted fallback key outside a git worktree', () => {
    makeHome();
    const plain = makeDir('codethon-identity-plain-');

    expect(getRepoRoot(plain)).toBeNull();
    expect(canonicalProjectKey(plain)).toBe(fs.realpathSync(plain));
    expect(canonicalProjectKey(plain + path.sep + '.')).toBe(fs.realpathSync(plain));
  });
});

describe('session identity persistence (#70)', () => {
  it('never silently forgets repos beyond the old prune-to-10 limit', () => {
    makeHome();
    const dirs: string[] = [];
    for (let i = 0; i < 12; i++) {
      const dir = makeRepoDir(`codethon-identity-many-${i}-`);
      dirs.push(dir);
      setSessionProjectId(`p-${i}`, dir);
    }

    expect(listRecentRepos()).toHaveLength(12);
    expect(getSessionProjectId(dirs[0])).toBe('p-0');
    expect(getSessionProjectId(dirs[11])).toBe('p-11');
  });

  it('still resolves legacy raw-path sessions.json keys and rewrites them canonically', () => {
    const home = makeHome();
    const repo = makeRepoDir();
    // Two legacy spellings of the same repo: the newer lastUsed must win.
    const legacy: Record<string, { projectId: string; lastUsed: string }> = {
      [repo + path.sep]: { projectId: 'p-old', lastUsed: '2026-01-01T00:00:00.000Z' },
      [repo + path.sep + '.' + path.sep]: { projectId: 'p-legacy', lastUsed: '2026-02-01T00:00:00.000Z' },
    };
    fs.writeFileSync(path.join(home, 'sessions.json'), JSON.stringify(legacy, null, 2), 'utf-8');

    expect(getSessionProjectId(repo)).toBe('p-legacy');

    setSessionProjectId('p-new', repo);
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'sessions.json'), 'utf-8'));
    expect(Object.keys(parsed)).toEqual([canonicalProjectKey(repo)]);
    expect(parsed[canonicalProjectKey(repo)].projectId).toBe('p-new');
  });

  it('round-trips the current-project API outside a git repo across restarts (file-backed)', () => {
    const home = makeHome();
    const plain = makeDir('codethon-identity-plaincwd-');
    process.chdir(plain);
    try {
      setCurrentProjectId('p-cur');
      expect(getCurrentProjectId()).toBe('p-cur');
    } finally {
      process.chdir(suiteCwd);
    }

    // Identity came from the persisted fallback key, not process memory:
    // the on-disk record is keyed by the canonical non-git key.
    const parsed = JSON.parse(fs.readFileSync(path.join(home, 'sessions.json'), 'utf-8'));
    expect(Object.keys(parsed)).toEqual([fs.realpathSync(plain)]);
    expect(parsed[fs.realpathSync(plain)].projectId).toBe('p-cur');

    setCurrentProjectId(null, plain);
    expect(getSessionProjectId(plain)).toBeNull();
  });
});

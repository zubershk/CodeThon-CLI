import { spawn } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from '../utils/home';
import { sanitizeEnv } from '../utils/env';
import type { SessionStore } from './session-store';

/**
 * Git-shadow snapshots (#162, ADR 0002): per-iteration working-tree
 * snapshots for JobLoop execute runs, stored in a shadow git repo
 * under CODETHON_HOME (never the project's own `.git`). Attribution
 * (changed paths per iteration) is recorded on checkpoint records by
 * JobLoop; undo/redo here replay attributed paths only from the
 * recorded trees. Every failure path warns-and-continues: snapshots
 * must never block the run's writes.
 */

export interface SnapshotAttribution {
  iteration: number;
  tree: string;
  commit: string;
  previousTree: string | null;
  changedPaths: string[];
  skippedOversize?: string[];
}

export interface SnapshotResult extends SnapshotAttribution {
  unchanged: boolean;
}

export interface SnapshotConfig {
  enabled: boolean;
  maxFileBytes: number;
  retentionDays: number;
}

export const DEFAULT_SNAPSHOT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const DEFAULT_SNAPSHOT_RETENTION_DAYS = 7;

type Warn = (msg: string) => void;
const defaultWarn: Warn = (msg) => console.error(`[codethon] warning: ${msg}`);

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Validate the layered `snapshots` section (#162). Invalid values warn and fall back per-key. */
export function resolveSnapshotConfig(config: { snapshots?: unknown }, warn: Warn = defaultWarn): SnapshotConfig {
  const enabled = !(isRecord(config.snapshots) && config.snapshots.enabled === false);
  let maxFileBytes = DEFAULT_SNAPSHOT_MAX_FILE_BYTES;
  let retentionDays = DEFAULT_SNAPSHOT_RETENTION_DAYS;
  if (isRecord(config.snapshots)) {
    const rawMax = config.snapshots.maxFileBytes;
    if (rawMax !== undefined) {
      if (typeof rawMax === 'number' && Number.isFinite(rawMax) && rawMax >= 64 * 1024 && rawMax <= 64 * 1024 * 1024) {
        maxFileBytes = Math.round(rawMax);
      } else {
        warn('snapshots.maxFileBytes must be between 65536 and 67108864 (using default)');
      }
    }
    const rawRetention = config.snapshots.retentionDays;
    if (rawRetention !== undefined) {
      if (
        typeof rawRetention === 'number' &&
        Number.isFinite(rawRetention) &&
        rawRetention >= 1 &&
        rawRetention <= 365
      ) {
        retentionDays = Math.round(rawRetention);
      } else {
        warn('snapshots.retentionDays must be between 1 and 365 (using default)');
      }
    }
  }
  return { enabled, maxFileBytes, retentionDays };
}

/** Shadow git dir for a project: CODETHON_HOME/snapshots/<hash-of-canonical-key>/.git */
export function projectShadowGitDir(projectRoot: string, homeDir: string = getCodeThonHome()): string {
  const key = createHash('sha256').update(path.resolve(projectRoot)).digest('hex').slice(0, 16);
  return path.join(homeDir, 'snapshots', key, '.git');
}

const LOCKS = new Map<string, Promise<unknown>>();
async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = LOCKS.get(key) ?? Promise.resolve();
  const next = prev.catch(() => undefined).then(fn);
  LOCKS.set(key, next);
  try {
    return await next;
  } finally {
    if (LOCKS.get(key) === next) LOCKS.delete(key);
  }
}

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface GitShadowSnapshotsOptions {
  projectRoot: string;
  homeDir?: string;
  maxFileBytes?: number;
  retentionDays?: number;
  warn?: Warn;
}

export class GitShadowSnapshots {
  readonly projectRoot: string;
  readonly gitDir: string;
  private readonly maxFileBytes: number;
  private readonly retentionDays: number;
  private readonly warn: Warn;
  private initState: 'uninit' | 'ready' | 'failed' = 'uninit';
  private lastCommit: string | undefined;
  private lastTree: string | undefined;
  private warnedInit = false;
  private snapshotCount = 0;

  constructor(opts: GitShadowSnapshotsOptions) {
    this.projectRoot = path.resolve(opts.projectRoot);
    this.gitDir = projectShadowGitDir(this.projectRoot, opts.homeDir);
    this.maxFileBytes = opts.maxFileBytes ?? DEFAULT_SNAPSHOT_MAX_FILE_BYTES;
    this.retentionDays = opts.retentionDays ?? DEFAULT_SNAPSHOT_RETENTION_DAYS;
    this.warn = opts.warn ?? defaultWarn;
  }

  private gitEnv(): NodeJS.ProcessEnv {
    return {
      ...sanitizeEnv(),
      GIT_DIR: this.gitDir,
      GIT_WORK_TREE: this.projectRoot,
      GIT_INDEX_FILE: path.join(this.gitDir, 'index'),
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'CodeThon Snapshots',
      GIT_AUTHOR_EMAIL: 'codethon@localhost',
      GIT_COMMITTER_NAME: 'CodeThon Snapshots',
      GIT_COMMITTER_EMAIL: 'codethon@localhost',
    };
  }

  private runGit(args: string[], timeoutMs = 120_000, plainEnv = false): Promise<GitResult> {
    return new Promise((resolve) => {
      const child = spawn('git', args, {
        cwd: this.projectRoot,
        env: plainEnv ? sanitizeEnv() : this.gitEnv(),
        timeout: timeoutMs,
      });
      let stdout = '';
      let stderr = '';
      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');
      child.stdout.on('data', (c: string) => {
        if (stdout.length < 8 * 1024 * 1024) stdout += c;
      });
      child.stderr.on('data', (c: string) => {
        if (stderr.length < 1024 * 1024) stderr += c;
      });
      child.on('error', (err) => resolve({ code: -1, stdout, stderr: stderr || err.message }));
      child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }));
    });
  }

  private runGitBuffer(args: string[]): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const child = spawn('git', args, { cwd: this.projectRoot, env: this.gitEnv() });
      const chunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => chunks.push(c as Buffer));
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve(Buffer.concat(chunks));
        else reject(new Error(`git ${args[0]} exited ${code ?? 'null'}`));
      });
    });
  }

  private async ensureInit(): Promise<boolean> {
    if (this.initState === 'ready') return true;
    if (this.initState === 'failed') return false;
    try {
      if (!fs.existsSync(path.join(this.gitDir, 'config'))) {
        fs.mkdirSync(path.dirname(this.gitDir), { recursive: true });
        const init = await this.runGit(['init', '-q', '--bare', this.gitDir], 120_000, true);
        if (init.code !== 0) throw new Error(init.stderr.trim() || 'git init failed');
      }
      // Config via direct file append (3 fewer git spawns per init);
      // duplicate [core] sections are legal gitconfig and merge.
      const configPath = path.join(this.gitDir, 'config');
      fs.appendFileSync(
        configPath,
        '\n[user]\n\temail = codethon@localhost\n\tname = CodeThon Snapshots\n[core]\n\tautocrlf = false\n',
      );
      // Resume chain from the persisted latest ref, if any.
      if (fs.existsSync(path.join(this.gitDir, 'refs', 'codethon-snapshots', 'latest'))) {
        const rev = await this.runGit(['rev-parse', '--verify', '-q', 'refs/codethon-snapshots/latest^{commit}']);
        if (rev.code === 0 && rev.stdout.trim()) {
          this.lastCommit = rev.stdout.trim();
          const tree = await this.runGit(['rev-parse', `${this.lastCommit}^{tree}`]);
          if (tree.code === 0) this.lastTree = tree.stdout.trim();
        }
      }
      this.initState = 'ready';
      return true;
    } catch (err) {
      this.initState = 'failed';
      if (!this.warnedInit) {
        this.warnedInit = true;
        this.warn(
          `snapshots unavailable (${err instanceof Error ? err.message : String(err)}); continuing without snapshots`,
        );
      }
      return false;
    }
  }

  /** Parse `git status --porcelain -z` (rename pairs consume the next token). */
  private parseStatusPaths(out: string): string[] {
    const tokens = out.split('\0').filter((t) => t.length > 0);
    const paths: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (entry.length < 4) continue;
      const status = entry.slice(0, 2);
      const p = entry.slice(3);
      paths.push(p);
      if (status.includes('R') || status.includes('C')) {
        const dest = tokens[++i];
        if (dest) paths.push(dest);
      }
    }
    return paths;
  }

  /** Parse `git diff-tree --name-status -z` into every affected path (both sides of renames). */
  private parseNameStatusPaths(out: string): string[] {
    const tokens = out.split('\0').filter((t) => t.length > 0);
    const paths: string[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const status = tokens[i];
      if (/^[A-Z]\d*$/.test(status)) {
        if (status.startsWith('R') || status.startsWith('C')) {
          const from = tokens[++i];
          const to = tokens[++i];
          if (from) paths.push(from);
          if (to) paths.push(to);
        } else {
          const p = tokens[++i];
          if (p) paths.push(p);
        }
      }
    }
    return [...new Set(paths)];
  }

  /**
   * Take a snapshot of the current work tree. Returns the attribution
   * record, or undefined when snapshots are unavailable (warn-and-
   * continue is the caller's and this class's contract). The first
   * snapshot of a project is the baseline: previousTree=null and
   * changedPaths=[] so undo never targets it.
   */
  async snapshot(): Promise<SnapshotResult | undefined> {
    return withLock(this.gitDir, async () => {
      try {
        return await this.snapshotLocked();
      } catch (err) {
        this.warn(`snapshot failed (${err instanceof Error ? err.message : String(err)}); continuing without it`);
        return undefined;
      }
    });
  }

  private async snapshotLocked(): Promise<SnapshotResult | undefined> {
    if (!(await this.ensureInit())) return undefined;
    const hadPrevious = !!this.lastCommit && !!this.lastTree;

    const status = await this.runGit(['status', '--porcelain', '-z', '--untracked-files=all']);
    if (status.code !== 0) throw new Error(status.stderr.trim() || 'git status failed');
    const statusPaths = this.parseStatusPaths(status.stdout);

    const skippedOversize: string[] = [];
    if (statusPaths.length === 0 && hadPrevious) {
      return {
        iteration: 0,
        tree: this.lastTree as string,
        commit: this.lastCommit as string,
        previousTree: this.lastTree as string,
        changedPaths: [],
        unchanged: true,
      };
    }

    const keep: string[] = [];
    for (const rel of statusPaths) {
      const abs = path.join(this.projectRoot, rel);
      let size: number | undefined;
      try {
        const st = fs.statSync(abs);
        if (st.isDirectory()) {
          keep.push(rel);
          continue;
        }
        size = st.size;
      } catch {
        keep.push(rel); // deleted tracked path: record the deletion
        continue;
      }
      if (size > this.maxFileBytes) skippedOversize.push(rel);
      else keep.push(rel);
    }

    for (let i = 0; i < keep.length; i += 500) {
      const add = await this.runGit(['add', '-A', '--', ...keep.slice(i, i + 500)]);
      if (add.code !== 0) throw new Error(add.stderr.trim() || 'git add failed');
    }
    if (skippedOversize.length > 0) {
      const cached = await this.runGit(['ls-files', '-z', '--cached']);
      const cachedSet = new Set(cached.stdout.split('\0').filter(Boolean));
      for (const rel of skippedOversize) {
        if (cachedSet.has(rel)) {
          await this.runGit(['rm', '-r', '--cached', '--ignore-unmatch', '-q', '--', rel]);
        }
      }
    }

    const treeRes = await this.runGit(['write-tree']);
    if (treeRes.code !== 0) throw new Error(treeRes.stderr.trim() || 'git write-tree failed');
    const tree = treeRes.stdout.trim();

    if (hadPrevious && tree === this.lastTree) {
      return {
        iteration: 0,
        tree,
        commit: this.lastCommit as string,
        previousTree: tree,
        changedPaths: [],
        ...(skippedOversize.length ? { skippedOversize } : {}),
        unchanged: true,
      };
    }

    const commitArgs = ['commit-tree', tree];
    if (this.lastCommit) commitArgs.push('-p', this.lastCommit);
    commitArgs.push('-m', `codethon snapshot ${new Date().toISOString()}`);
    const commitRes = await this.runGit(commitArgs);
    if (commitRes.code !== 0) throw new Error(commitRes.stderr.trim() || 'git commit-tree failed');
    const commit = commitRes.stdout.trim();

    let changedPaths: string[] = [];
    if (hadPrevious && this.lastTree) {
      const diff = await this.runGit(['diff-tree', '--no-commit-id', '--name-status', '-r', '-z', this.lastTree, tree]);
      if (diff.code === 0) changedPaths = this.parseNameStatusPaths(diff.stdout);
    }

    // Loose-ref write instead of a git spawn (refs are plain files).
    const refPath = path.join(this.gitDir, 'refs', 'codethon-snapshots', 'latest');
    fs.mkdirSync(path.dirname(refPath), { recursive: true });
    const refTmp = `${refPath}.tmp-${process.pid}`;
    fs.writeFileSync(refTmp, `${commit}\n`);
    fs.renameSync(refTmp, refPath);
    const previousTree = hadPrevious ? (this.lastTree as string) : null;
    this.lastCommit = commit;
    this.lastTree = tree;
    this.snapshotCount++;
    if (this.snapshotCount % 20 === 0) await this.pruneRetention();
    return {
      iteration: 0,
      tree,
      commit,
      previousTree,
      changedPaths,
      ...(skippedOversize.length ? { skippedOversize } : {}),
      unchanged: false,
    };
  }

  private async pruneRetention(): Promise<void> {
    try {
      const refs = await this.runGit([
        'for-each-ref',
        '--format=%(refname) %(committerdate:unix)',
        'refs/codethon-snapshots/',
      ]);
      if (refs.code !== 0) return;
      const cutoff = Math.floor(Date.now() / 1000) - this.retentionDays * 24 * 60 * 60;
      for (const line of refs.stdout.split('\n')) {
        const m = /^(\S+) (\d+)$/.exec(line.trim());
        if (!m) continue;
        if (m[1] === 'refs/codethon-snapshots/latest') continue;
        if (Number(m[2]) < cutoff) await this.runGit(['update-ref', '-d', m[1]]);
      }
    } catch {
      /* retention is best-effort */
    }
  }

  /**
   * Restore the given paths to their state in `tree` (null tree =
   * absent everywhere): present paths are rewritten from blobs,
   * absent paths are removed from the work tree. Paths escaping the
   * project root are refused. Serialized with snapshot() via lock.
   */
  async restoreTreeForPaths(tree: string | null, paths: string[]): Promise<{ restored: string[]; removed: string[] }> {
    return withLock(this.gitDir, async () => {
      if (!(await this.ensureInit())) throw new Error('snapshots unavailable (shadow repo init failed)');
      const entries = new Map<string, { mode: string; oid: string }>();
      if (tree) {
        const ls = await this.runGit(['ls-tree', '-r', '-z', tree]);
        if (ls.code !== 0) throw new Error(ls.stderr.trim() || 'git ls-tree failed');
        for (const raw of ls.stdout.split('\0')) {
          if (!raw) continue;
          const tab = raw.indexOf('\t');
          if (tab < 0) continue;
          const meta = raw.slice(0, tab).split(' ');
          const p = raw.slice(tab + 1);
          if (meta.length === 3 && meta[1] === 'blob') entries.set(p, { mode: meta[0], oid: meta[2] });
        }
      }
      const restored: string[] = [];
      const removed: string[] = [];
      for (const rel of paths) {
        const abs = path.resolve(this.projectRoot, rel);
        const relToRoot = path.relative(this.projectRoot, abs);
        if (relToRoot.startsWith('..') || path.isAbsolute(relToRoot)) {
          throw new Error(`refusing to restore path outside the project: ${rel}`);
        }
        const entry = entries.get(rel);
        if (entry) {
          const buf = await this.runGitBuffer(['cat-file', 'blob', entry.oid]);
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, buf);
          try {
            fs.chmodSync(abs, entry.mode === '100755' ? 0o755 : 0o644);
          } catch {
            /* mode bits are best-effort off POSIX */
          }
          restored.push(rel);
        } else if (fs.existsSync(abs)) {
          const st = fs.statSync(abs);
          if (st.isDirectory()) throw new Error(`refusing to remove directory for attributed file path: ${rel}`);
          fs.rmSync(abs);
          removed.push(rel);
        }
      }
      return { restored, removed };
    });
  }
}

// ── Undo/redo over session-store checkpoint attributions ─────────────

export interface UndoOutcome {
  ok: boolean;
  message: string;
  sessionId?: string;
  iteration?: number;
  changedPaths?: string[];
  restored?: string[];
  removed?: string[];
  rewound?: boolean;
}

interface AttributedCheckpoint {
  sessionId: string;
  iteration: number;
  tree: string;
  previousTree: string | null;
  changedPaths: string[];
  ts: string;
  seq: number;
}

function collectAttributions(store: SessionStore): AttributedCheckpoint[] {
  const out: AttributedCheckpoint[] = [];
  for (const meta of store.listSessions()) {
    const loaded = store.loadSession(meta.sessionId);
    if (!loaded) continue;
    for (const rec of loaded.records) {
      if (rec.type !== 'checkpoint' || !isRecord(rec.data.shadow)) continue;
      const shadow = rec.data.shadow;
      if (typeof shadow.tree !== 'string' || !Array.isArray(shadow.changedPaths) || shadow.changedPaths.length === 0) {
        continue;
      }
      out.push({
        sessionId: meta.sessionId,
        iteration:
          typeof shadow.iteration === 'number'
            ? shadow.iteration
            : typeof rec.data.iteration === 'number'
              ? rec.data.iteration
              : 0,
        tree: shadow.tree,
        previousTree: typeof shadow.previousTree === 'string' ? shadow.previousTree : null,
        changedPaths: shadow.changedPaths.filter((p): p is string => typeof p === 'string'),
        ts: rec.ts,
        seq: rec.seq,
      });
    }
  }
  out.sort((a, b) => (a.ts < b.ts ? -1 : a.ts > b.ts ? 1 : a.seq - b.seq));
  return out;
}

function undoRedoKeys(store: SessionStore): { undone: Set<string> } {
  // Net state per iteration: undone while #undo records exceed #redo
  // records for that session+iteration (undo/redo cycles re-arm).
  const undoCounts = new Map<string, number>();
  const redoCounts = new Map<string, number>();
  for (const meta of store.listSessions()) {
    const loaded = store.loadSession(meta.sessionId);
    if (!loaded) continue;
    for (const rec of loaded.records) {
      if (rec.type !== 'snapshot-undo' && rec.type !== 'snapshot-redo') continue;
      const key = `${meta.sessionId}:${typeof rec.data.iteration === 'number' ? rec.data.iteration : '?'}`;
      const counts = rec.type === 'snapshot-undo' ? undoCounts : redoCounts;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const undone = new Set<string>();
  for (const [key, count] of undoCounts) {
    if (count > (redoCounts.get(key) ?? 0)) undone.add(key);
  }
  return { undone };
}

function findCheckpointRecord(store: SessionStore, sessionId: string, iteration: number) {
  const loaded = store.loadSession(sessionId);
  if (!loaded) return undefined;
  for (let i = loaded.records.length - 1; i >= 0; i--) {
    const rec = loaded.records[i];
    if (rec.type === 'checkpoint' && rec.data.iteration === iteration) return rec;
  }
  return undefined;
}

/** Append a copy of an earlier checkpoint so resume rewinds to it (ADR 0002). */
function appendRewindCheckpoint(store: SessionStore, sessionId: string, iteration: number): boolean {
  const rec = findCheckpointRecord(store, sessionId, iteration);
  if (!rec) return false;
  store.appendRecord(sessionId, 'checkpoint', { ...rec.data });
  return true;
}

/**
 * Undo the latest snapshot-attributed iteration that is not already
 * undone: restore its paths to the previous tree, persist a
 * snapshot-undo record, and rewind the resume checkpoint.
 */
export async function performUndo(
  store: SessionStore,
  projectRoot: string,
  opts: { homeDir?: string; warn?: Warn; dryRun?: boolean } = {},
): Promise<UndoOutcome> {
  const attributions = collectAttributions(store);
  if (attributions.length === 0) {
    return { ok: false, message: 'Nothing to undo: no snapshot-attributed iterations found for this project.' };
  }
  const { undone } = undoRedoKeys(store);
  const target = [...attributions].reverse().find((a) => !undone.has(`${a.sessionId}:${a.iteration}`));
  if (!target) {
    return { ok: false, message: 'Nothing more to undo: every attributed iteration is already undone (use /redo).' };
  }
  if (opts.dryRun) {
    return {
      ok: true,
      message: `[DRY RUN] Would undo iteration ${target.iteration}: ${target.changedPaths.join(', ')}`,
      sessionId: target.sessionId,
      iteration: target.iteration,
      changedPaths: target.changedPaths,
      restored: [],
      removed: [],
      rewound: false,
    };
  }
  const shadow = new GitShadowSnapshots({ projectRoot, homeDir: opts.homeDir, warn: opts.warn });
  const applied = await shadow.restoreTreeForPaths(target.previousTree, target.changedPaths);
  store.appendRecord(target.sessionId, 'snapshot-undo', {
    iteration: target.iteration,
    tree: target.tree,
    previousTree: target.previousTree,
    changedPaths: target.changedPaths,
    restored: applied.restored,
    removed: applied.removed,
    at: new Date().toISOString(),
  });
  const rewound = appendRewindCheckpoint(store, target.sessionId, Math.max(0, target.iteration - 1));
  return {
    ok: true,
    message: `Undid iteration ${target.iteration} (${target.changedPaths.length} path(s)${rewound ? ', checkpoint rewound' : ''}).`,
    sessionId: target.sessionId,
    iteration: target.iteration,
    changedPaths: target.changedPaths,
    restored: applied.restored,
    removed: applied.removed,
    rewound,
  };
}

/**
 * Redo the latest undone iteration: re-apply its forward tree for the
 * attributed paths and forward the resume checkpoint again.
 */
export async function performRedo(
  store: SessionStore,
  projectRoot: string,
  opts: { homeDir?: string; warn?: Warn; dryRun?: boolean } = {},
): Promise<UndoOutcome> {
  const { undone } = undoRedoKeys(store);
  if (undone.size === 0) {
    return { ok: false, message: 'Nothing to redo: no staged undo found for this project.' };
  }
  const attributions = collectAttributions(store);
  // Replay in original chronological order: earliest undone iteration first.
  const target = attributions.find((a) => undone.has(`${a.sessionId}:${a.iteration}`));
  if (!target) {
    return { ok: false, message: 'Nothing to redo: no staged undo found for this project.' };
  }
  if (opts.dryRun) {
    return {
      ok: true,
      message: `[DRY RUN] Would redo iteration ${target.iteration}: ${target.changedPaths.join(', ')}`,
      sessionId: target.sessionId,
      iteration: target.iteration,
      changedPaths: target.changedPaths,
      restored: [],
      removed: [],
      rewound: false,
    };
  }
  const shadow = new GitShadowSnapshots({ projectRoot, homeDir: opts.homeDir, warn: opts.warn });
  const applied = await shadow.restoreTreeForPaths(target.tree, target.changedPaths);
  store.appendRecord(target.sessionId, 'snapshot-redo', {
    iteration: target.iteration,
    tree: target.tree,
    previousTree: target.previousTree,
    changedPaths: target.changedPaths,
    restored: applied.restored,
    removed: applied.removed,
    at: new Date().toISOString(),
  });
  const rewound = appendRewindCheckpoint(store, target.sessionId, target.iteration);
  return {
    ok: true,
    message: `Redid iteration ${target.iteration} (${target.changedPaths.length} path(s)${rewound ? ', checkpoint restored' : ''}).`,
    sessionId: target.sessionId,
    iteration: target.iteration,
    changedPaths: target.changedPaths,
    restored: applied.restored,
    removed: applied.removed,
    rewound,
  };
}

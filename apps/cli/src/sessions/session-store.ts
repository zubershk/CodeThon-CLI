import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { canonicalProjectKey } from '../utils/config';
import { warnCorrupt, writeFileAtomic } from '../utils/file-utils';
import { getCodeThonHome } from '../utils/home';
import { redactSecrets, redactValue } from '../security/redact';

/**
 * Versioned append-only session store (P2 core, issue #71).
 *
 * Layout under CODETHON_HOME (see utils/home.ts):
 *   sessions/<projectHash>/<sessionId>.meta.json      {schema:1, ...}
 *   sessions/<projectHash>/<sessionId>.events.jsonl   one JSON record/line
 *   sessions/<projectHash>/<sessionId>.lock           transient lockfile
 *
 * <projectHash> is a sha256 prefix of the canonical project key
 * (utils/config.ts), so every spelling of the same repo lands in one dir.
 *
 * Records are stamped schema:1 with a per-session monotonic seq assigned
 * under lock. Appends fsync; a torn tail (crash mid-write) is terminated
 * with a newline on the next append so the fragment quarantines as its
 * own unreadable line instead of merging with the next record. Loading
 * skips and counts corrupt lines (existing warnCorrupt pattern) and
 * never throws on bad records. Payloads are deep-redacted before write.
 *
 * This module is the storage core only: no REPL/execute wiring yet
 * (migration #72, usage #73, REPL resume #77, execute resume #78).
 */

export const SESSION_SCHEMA_VERSION = 1;

export type SessionStatus = 'open' | 'completed' | 'failed' | 'cancelled';

export interface SessionMeta {
  schema: typeof SESSION_SCHEMA_VERSION;
  sessionId: string;
  projectKey: string;
  kind: string;
  title: string | null;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
}

export interface SessionRecord {
  schema: typeof SESSION_SCHEMA_VERSION;
  seq: number;
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

export interface LoadedSession {
  meta: SessionMeta;
  records: SessionRecord[];
  /** Lines skipped as unreadable/invalid (torn fragments, wrong schema). */
  corruptLines: number;
  /** True when the events file does not end with a newline (torn write). */
  tornTail: boolean;
}

export interface PruneSessionsOptions {
  /** Terminal sessions not updated within this window are candidates (default 90 days). */
  maxAgeMs?: number;
  /** Keep at most this many sessions total, removing oldest terminal ones first (default 500). */
  maxCount?: number;
  /** Report candidates without deleting anything. */
  dryRun?: boolean;
}

export interface PruneReport {
  candidates: string[];
  removed: string[];
  keptActive: number;
  total: number;
}

export interface StoreHealth {
  total: number;
  byStatus: Record<string, number>;
  byKind: Record<string, number>;
  /** Meta files present on disk that listing could not read. */
  corruptMetaFiles: number;
  /** Unreadable event lines across scanned sessions (capped scan). */
  corruptEventLines: number;
  tornTailSessions: number;
  scannedSessions: number;
  locks: { total: number; stale: number };
  migration: { lastRunAt: string; runsTracked: number } | null;
  pruneCandidates: number;
}

export interface CreateSessionOptions {
  kind?: string;
  title?: string;
  status?: SessionStatus;
}

export interface SessionStoreOptions {
  /** Lock files untouched longer than this are presumed abandoned. */
  staleLockMs?: number;
  /** Max wait for a contended lock before throwing. */
  lockTimeoutMs?: number;
}

export class SessionStore {
  readonly projectKey: string;
  readonly projectDir: string;
  private readonly staleLockMs: number;
  private readonly lockTimeoutMs: number;

  constructor(projectKey: string = canonicalProjectKey(), options: SessionStoreOptions = {}) {
    this.projectKey = projectKey;
    const hash = crypto.createHash('sha256').update(projectKey).digest('hex').slice(0, 32);
    this.projectDir = path.join(getCodeThonHome(), 'sessions', hash);
    this.staleLockMs = options.staleLockMs ?? 30_000;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5_000;
  }

  createSession(options: CreateSessionOptions = {}): SessionMeta {
    fs.mkdirSync(this.projectDir, { recursive: true });
    for (let attempt = 0; attempt < 10; attempt++) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const sessionId = `${stamp}-${crypto.randomBytes(4).toString('hex')}`;
      try {
        // Exclusive-create the events file first: on collision (or a
        // leftover from a crashed create) retry with a fresh id. A
        // crash between this and the meta write leaves an orphan events
        // file, which listing ignores because it keys off meta files.
        fs.writeFileSync(this.eventsPath(sessionId), '', { encoding: 'utf-8', flag: 'wx' });
      } catch {
        continue;
      }
      const now = new Date().toISOString();
      const meta: SessionMeta = {
        schema: SESSION_SCHEMA_VERSION,
        sessionId,
        projectKey: this.projectKey,
        kind: redactSecrets(options.kind ?? 'session'),
        title: options.title ? redactSecrets(options.title) : null,
        status: options.status ?? 'open',
        createdAt: now,
        updatedAt: now,
        lastSeq: 0,
      };
      this.writeMeta(meta);
      return meta;
    }
    throw new Error('failed to allocate a unique session id');
  }

  appendRecord(sessionId: string, type: string, data: Record<string, unknown> = {}): SessionRecord {
    return this.withLock(sessionId, () => {
      const meta = this.readMeta(sessionId);
      if (!meta) throw new Error(`session not found: ${sessionId}`);
      // JSON round-trip first: validates serializability (circular data
      // throws here, under lock, and the lock is released by withLock)
      // and normalizes the payload before redaction.
      const safeData = redactValue(JSON.parse(JSON.stringify(data ?? {}))) as Record<string, unknown>;
      const eventsPath = this.eventsPath(sessionId);
      const seq = Math.max(meta.lastSeq, this.tailSeq(eventsPath)) + 1;
      const record: SessionRecord = {
        schema: SESSION_SCHEMA_VERSION,
        seq,
        ts: new Date().toISOString(),
        type,
        data: safeData,
      };
      this.appendLine(eventsPath, JSON.stringify(record));
      meta.lastSeq = seq;
      meta.updatedAt = new Date().toISOString();
      this.writeMeta(meta);
      return record;
    });
  }

  loadSession(sessionId: string): LoadedSession | null {
    const meta = this.readMeta(sessionId);
    if (!meta) return null;
    const eventsPath = this.eventsPath(sessionId);
    let content = '';
    try {
      content = fs.readFileSync(eventsPath, 'utf-8');
    } catch {
      content = '';
    }
    const tornTail = content.length > 0 && !content.endsWith('\n');
    const records: SessionRecord[] = [];
    let corruptLines = 0;
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      let rec: SessionRecord;
      try {
        rec = JSON.parse(line) as SessionRecord;
      } catch {
        corruptLines++;
        continue;
      }
      if (
        !rec ||
        rec.schema !== SESSION_SCHEMA_VERSION ||
        typeof rec.seq !== 'number' ||
        typeof rec.type !== 'string'
      ) {
        corruptLines++;
        continue;
      }
      records.push(rec);
    }
    if (corruptLines > 0) {
      warnCorrupt(`${eventsPath} (${corruptLines} unreadable line${corruptLines === 1 ? '' : 's'} skipped)`);
    }
    return { meta, records, corruptLines, tornTail };
  }

  listSessions(): SessionMeta[] {
    if (!fs.existsSync(this.projectDir)) return [];
    const metas: SessionMeta[] = [];
    for (const name of fs.readdirSync(this.projectDir)) {
      if (!name.endsWith('.meta.json')) continue;
      const sessionId = name.slice(0, -'.meta.json'.length);
      const meta = this.readMeta(sessionId);
      if (meta) metas.push(meta);
    }
    metas.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.sessionId.localeCompare(a.sessionId));
    return metas;
  }

  /** Updates mutable meta fields only; identity/schema/seq are not patchable. */
  updateMeta(sessionId: string, patch: Partial<Pick<SessionMeta, 'kind' | 'title' | 'status'>>): SessionMeta {
    return this.withLock(sessionId, () => {
      const meta = this.readMeta(sessionId);
      if (!meta) throw new Error(`session not found: ${sessionId}`);
      if (patch.kind !== undefined) meta.kind = redactSecrets(patch.kind);
      if (patch.title !== undefined) meta.title = patch.title ? redactSecrets(patch.title) : null;
      if (patch.status !== undefined) meta.status = patch.status;
      meta.updatedAt = new Date().toISOString();
      this.writeMeta(meta);
      return meta;
    });
  }

  /**
   * Explicit retention prune (#79): removes terminal (non-open) sessions
   * older than maxAgeMs and, if still over maxCount total, the oldest
   * remaining terminal ones. Open sessions are never candidates. With
   * dryRun, only reports candidates (doctor preview).
   */
  pruneSessions(options: PruneSessionsOptions = {}): PruneReport {
    const now = Date.now();
    const maxAgeMs = options.maxAgeMs ?? 90 * 24 * 60 * 60 * 1000;
    const maxCount = options.maxCount ?? 500;
    const all = this.listSessions();
    const terminalOldestFirst = all
      .filter((m) => m.status !== 'open')
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.sessionId.localeCompare(b.sessionId));

    const candidateSet = new Set<string>();
    for (const m of terminalOldestFirst) {
      if (now - Date.parse(m.updatedAt) > maxAgeMs) candidateSet.add(m.sessionId);
    }
    let remaining = all.length - candidateSet.size;
    if (remaining > maxCount) {
      for (const m of terminalOldestFirst) {
        if (remaining <= maxCount) break;
        if (!candidateSet.has(m.sessionId)) {
          candidateSet.add(m.sessionId);
          remaining--;
        }
      }
    }

    const candidates = [...candidateSet];
    const removed: string[] = [];
    if (!options.dryRun) {
      for (const id of candidates) {
        for (const p of [this.metaPath(id), this.eventsPath(id), this.lockPath(id)]) {
          try {
            fs.rmSync(p, { force: true });
          } catch {
            /* already gone */
          }
        }
        removed.push(id);
      }
    }
    return { candidates, removed, keptActive: all.filter((m) => m.status === 'open').length, total: all.length };
  }

  /**
   * Branch a session into a new session (fork-at-message): records
   * with seq <= uptoSeq (all when omitted) are copied in order and
   * renumbered from 1 in the fork; the source is never modified.
   */
  forkSession(sourceSessionId: string, options: { uptoSeq?: number; title?: string } = {}): SessionMeta {
    const loaded = this.loadSession(sourceSessionId);
    if (!loaded) throw new Error(`session not found: ${sourceSessionId}`);
    const meta = this.createSession({ kind: loaded.meta.kind, title: options.title ?? loaded.meta.title ?? undefined });
    const upto = options.uptoSeq ?? Number.POSITIVE_INFINITY;
    for (const rec of loaded.records) {
      if (rec.seq > upto) break;
      this.appendRecord(meta.sessionId, rec.type, rec.data);
    }
    return this.readMeta(meta.sessionId) ?? meta;
  }

  private metaPath(sessionId: string): string {
    return path.join(this.projectDir, `${sessionId}.meta.json`);
  }

  private eventsPath(sessionId: string): string {
    return path.join(this.projectDir, `${sessionId}.events.jsonl`);
  }

  private lockPath(sessionId: string): string {
    return path.join(this.projectDir, `${sessionId}.lock`);
  }

  private readMeta(sessionId: string): SessionMeta | null {
    const p = this.metaPath(sessionId);
    if (!fs.existsSync(p)) return null;
    try {
      const meta = JSON.parse(fs.readFileSync(p, 'utf-8')) as SessionMeta;
      if (!meta || meta.schema !== SESSION_SCHEMA_VERSION || typeof meta.sessionId !== 'string') {
        warnCorrupt(p);
        return null;
      }
      return meta;
    } catch {
      warnCorrupt(p);
      return null;
    }
  }

  private writeMeta(meta: SessionMeta): void {
    writeFileAtomic(this.metaPath(meta.sessionId), JSON.stringify(meta, null, 2));
  }

  /** Highest seq among recent complete lines; reconciles meta after a crash between line append and meta update. */
  private tailSeq(eventsPath: string): number {
    let size = 0;
    try {
      size = fs.statSync(eventsPath).size;
    } catch {
      return 0;
    }
    if (size === 0) return 0;
    const TAIL_BYTES = 65536;
    const start = Math.max(0, size - TAIL_BYTES);
    const fd = fs.openSync(eventsPath, 'r');
    try {
      const buf = Buffer.alloc(size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      const lines = buf.toString('utf-8').split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        if (!line) continue;
        try {
          const rec = JSON.parse(line) as { seq?: unknown };
          if (typeof rec?.seq === 'number') return rec.seq;
        } catch {
          // Torn/fragment line: keep scanning backwards for a valid record.
        }
      }
      return 0;
    } finally {
      fs.closeSync(fd);
    }
  }

  private appendLine(eventsPath: string, line: string): void {
    // 'a+': writes still append atomically at EOF, but the fd stays
    // readable for the torn-tail check (plain 'a' cannot be read).
    const fd = fs.openSync(eventsPath, 'a+');
    try {
      const stat = fs.fstatSync(fd);
      if (stat.size > 0) {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, stat.size - 1);
        // Terminate a torn fragment so it quarantines as its own line
        // instead of merging with the record being appended.
        if (last[0] !== 0x0a) fs.writeSync(fd, '\n');
      }
      fs.writeSync(fd, `${line}\n`, undefined, 'utf-8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  private withLock<T>(sessionId: string, fn: () => T): T {
    return withLockFile(this.lockPath(sessionId), fn, {
      staleLockMs: this.staleLockMs,
      lockTimeoutMs: this.lockTimeoutMs,
    });
  }
}

/**
 * Run fn under an exclusive lockfile at lockPath (created with 'wx'),
 * released token-checked in a finally. Stale locks untouched for
 * staleLockMs are presumed abandoned and recovered best-effort.
 * Shared by SessionStore (per-session locks) and the legacy migration
 * (per-project migration lock).
 */
export function withLockFile<T>(lockPath: string, fn: () => T, options: SessionStoreOptions = {}): T {
  const token = acquireLockFile(lockPath, options.staleLockMs ?? 30_000, options.lockTimeoutMs ?? 5_000);
  try {
    return fn();
  } finally {
    releaseLockFile(lockPath, token);
  }
}

function acquireLockFile(lockPath: string, staleLockMs: number, lockTimeoutMs: number): string {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + lockTimeoutMs;
  for (;;) {
    try {
      const fd = fs.openSync(lockPath, 'wx');
      try {
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, token, acquiredAt: new Date().toISOString() }),
          'utf-8',
        );
      } finally {
        fs.closeSync(fd);
      }
      return token;
    } catch (err) {
      // Windows surfaces lock contention as EPERM (not EEXIST) while the
      // holder's create fd is still open - treat it as contention, same
      // as POSIX EEXIST (observed flaking the project-lock race on Node 20).
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST' && code !== 'EPERM') throw err;
    }
    // Best-effort stale recovery: a lock untouched for staleLockMs is
    // presumed abandoned by a dead holder. Re-stat right before unlink
    // narrows the race with a waiter that just recreated it.
    try {
      const before = fs.statSync(lockPath);
      if (Date.now() - before.mtimeMs > staleLockMs) {
        const after = fs.statSync(lockPath);
        if (after.mtimeMs === before.mtimeMs && after.ino === before.ino) {
          try {
            fs.unlinkSync(lockPath);
          } catch {
            /* another waiter won */
          }
        }
        continue;
      }
    } catch {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for lock (${lockPath})`);
    }
    // Synchronous backoff: lock holds are short (one append + meta write,
    // or one migration pass).
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
  }
}

function releaseLockFile(lockPath: string, token: string): void {
  try {
    const raw = JSON.parse(fs.readFileSync(lockPath, 'utf-8')) as { token?: unknown };
    if (raw && raw.token === token) fs.unlinkSync(lockPath);
  } catch {
    // Lock already gone or replaced; never delete another holder's lock.
  }
}

/**
 * Read-only store health summary for `ct doctor` (#79). Scans at most
 * `scanLimit` sessions for corrupt/torn event counts so doctor stays
 * fast on large stores; meta/lock/migration state is counted directly
 * from the project directory listing.
 */
export function summarizeStoreHealth(store: SessionStore, scanLimit = 200): StoreHealth {
  const sessions = store.listSessions();
  const byStatus: Record<string, number> = {};
  const byKind: Record<string, number> = {};
  for (const m of sessions) {
    byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
    byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
  }

  let corruptMetaFiles = 0;
  let locksTotal = 0;
  let locksStale = 0;
  let migration: StoreHealth['migration'] = null;
  const dir = store.projectDir;
  if (fs.existsSync(dir)) {
    const listed = new Set(sessions.map((m) => m.sessionId));
    for (const name of fs.readdirSync(dir)) {
      if (name.endsWith('.meta.json')) {
        const id = name.slice(0, -'.meta.json'.length);
        if (!listed.has(id)) corruptMetaFiles++;
      } else if (name.endsWith('.lock')) {
        locksTotal++;
        try {
          const stat = fs.statSync(path.join(dir, name));
          if (Date.now() - stat.mtimeMs > 30_000) locksStale++;
        } catch {
          /* lock vanished mid-scan */
        }
      } else if (name === '.legacy-migration.json') {
        try {
          const marker = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf-8')) as {
            lastRunAt?: unknown;
            runs?: Record<string, unknown>;
          };
          migration = {
            lastRunAt: typeof marker.lastRunAt === 'string' ? marker.lastRunAt : 'unknown',
            runsTracked: marker.runs ? Object.keys(marker.runs).length : 0,
          };
        } catch {
          migration = { lastRunAt: 'corrupt', runsTracked: 0 };
        }
      }
    }
  }

  let corruptEventLines = 0;
  let tornTailSessions = 0;
  const scanned = sessions.slice(0, scanLimit);
  for (const m of scanned) {
    const loaded = store.loadSession(m.sessionId);
    if (!loaded) continue;
    corruptEventLines += loaded.corruptLines;
    if (loaded.tornTail) tornTailSessions++;
  }

  return {
    total: sessions.length,
    byStatus,
    byKind,
    corruptMetaFiles,
    corruptEventLines,
    tornTailSessions,
    scannedSessions: scanned.length,
    locks: { total: locksTotal, stale: locksStale },
    migration,
    pruneCandidates: store.pruneSessions({ dryRun: true }).candidates.length,
  };
}

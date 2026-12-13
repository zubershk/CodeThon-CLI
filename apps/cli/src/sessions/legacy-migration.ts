import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { ExecutionJournal } from '../journal/execution-journal';
import { loadProject } from '../memory/project-store';
import { canonicalProjectKey, getProjectsDir, getSessionProjectId } from '../utils/config';
import { warnCorrupt, writeFileAtomic } from '../utils/file-utils';
import { getCodeThonHome } from '../utils/home';
import { SessionStore, withLockFile } from './session-store';

/**
 * Legacy store migration (P2, issue #72).
 *
 * One-way, idempotent import of pre-session-store state into the
 * SessionStore, per canonical project:
 *   - execution journals (runs/<runId>/{meta.json,events.jsonl,checkpoint.json}
 *     under CODETHON_HOME, plus the legacy <repo>/.codethon/runs root)
 *     become kind:'run' sessions: a 'run-meta' record, then one
 *     'journal-event' record per valid journal event in order; the
 *     per-run checkpoint.json becomes a 'checkpoint' record.
 *   - latest-runtime-checkpoint.json (CheckpointStore) becomes a
 *     'checkpoint' record on its run's session (deduped against the
 *     journal checkpoint by savedAt — AgentRuntime writes the same
 *     payload to both), or a standalone kind:'checkpoint' session.
 *   - JobLoop checkpoints (checkpoints/execute-<hash16>.json) become
 *     kind:'execute-checkpoint' sessions with a snapshot record,
 *     matched to this project by hash prefix.
 *   - project.json state becomes kind:'project-state' snapshot records
 *     on a stable session, linked via the sessions.json projectId.
 *
 * Nothing legacy is deleted or modified. Unreadable files are
 * quarantined by path (counted in the report, reported once per content
 * fingerprint) and never abort the pass. A per-project marker file
 * (.legacy-migration.json in the store dir) tracks imported counts and
 * fingerprints so re-runs import only deltas; if the marker is lost it
 * is rebuilt from the store's own run-meta records. The whole pass runs
 * under a per-project lockfile so concurrent startups cannot double-import.
 *
 * Entry point: migrateLegacyStores() — called from CLI startup for the
 * current project (src/index.ts) and available to doctor (#79) later.
 */

export interface QuarantineEntry {
  path: string;
  reason: string;
}

export interface MigrationReport {
  projectKey: string;
  sessionsCreated: number;
  recordsAppended: number;
  runsSeen: number;
  alreadyMigrated: number;
  skippedOtherProjects: number;
  quarantined: QuarantineEntry[];
}

interface MarkerRun {
  sessionId: string;
  eventsImported: number;
  metaFingerprint: string;
  journalCheckpointFingerprint: string | null;
  journalCheckpointSavedAt: string | null;
}

interface MarkerCheckpointFile {
  fingerprint: string;
  sessionId: string | null;
}

interface MarkerProjectState {
  projectId: string;
  fingerprint: string;
  sessionId: string;
}

interface MigrationMarker {
  schema: 1;
  projectKey: string;
  projectId: string | null;
  firstMigratedAt: string;
  lastRunAt: string;
  runs: Record<string, MarkerRun>;
  checkpointFiles: Record<string, MarkerCheckpointFile>;
  projectState: MarkerProjectState | null;
  quarantinedFingerprints: Record<string, string>;
}

const MARKER_FILE = '.legacy-migration.json';
const MARKER_LOCK_FILE = '.legacy-migration.lock';

export function migrateLegacyStores(options: { projectKey?: string; store?: SessionStore } = {}): MigrationReport {
  const projectKey = options.projectKey ?? canonicalProjectKey();
  const store = options.store ?? new SessionStore(projectKey);
  const report: MigrationReport = {
    projectKey,
    sessionsCreated: 0,
    recordsAppended: 0,
    runsSeen: 0,
    alreadyMigrated: 0,
    skippedOtherProjects: 0,
    quarantined: [],
  };
  return withLockFile(path.join(store.projectDir, MARKER_LOCK_FILE), () => migrateLocked(store, projectKey, report), {
    staleLockMs: 120_000,
    lockTimeoutMs: 10_000,
  });
}

function fingerprint(content: string): string {
  return crypto.createHash('sha256').update(content).digest('hex').slice(0, 16);
}

function freshMarker(projectKey: string): MigrationMarker {
  const now = new Date().toISOString();
  return {
    schema: 1,
    projectKey,
    projectId: null,
    firstMigratedAt: now,
    lastRunAt: now,
    runs: {},
    checkpointFiles: {},
    projectState: null,
    quarantinedFingerprints: {},
  };
}

function markerPath(store: SessionStore): string {
  return path.join(store.projectDir, MARKER_FILE);
}

function loadMarker(store: SessionStore, projectKey: string): MigrationMarker {
  const p = markerPath(store);
  if (fs.existsSync(p)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(p, 'utf-8')) as MigrationMarker;
      if (parsed && parsed.schema === 1 && typeof parsed.runs === 'object' && parsed.runs !== null) {
        return {
          ...freshMarker(projectKey),
          ...parsed,
          runs: parsed.runs ?? {},
          checkpointFiles: parsed.checkpointFiles ?? {},
          quarantinedFingerprints: parsed.quarantinedFingerprints ?? {},
        };
      }
      warnCorrupt(p);
    } catch {
      warnCorrupt(p);
    }
  }
  const marker = freshMarker(projectKey);
  rebuildRunsFromStore(store, marker);
  return marker;
}

function rebuildRunsFromStore(store: SessionStore, marker: MigrationMarker): void {
  for (const meta of store.listSessions()) {
    if (meta.kind !== 'run') continue;
    const loaded = store.loadSession(meta.sessionId);
    if (!loaded) continue;
    let runId: string | null = null;
    let metaFp = '';
    let eventsImported = 0;
    let journalCheckpointFingerprint: string | null = null;
    let journalCheckpointSavedAt: string | null = null;
    for (const rec of loaded.records) {
      if (rec.type === 'run-meta') {
        const data = rec.data as { runId?: unknown; meta?: Record<string, unknown> };
        if (typeof data.runId === 'string') runId = data.runId;
        if (data.meta) metaFp = runMetaFingerprint(data.meta);
      } else if (rec.type === 'journal-event') {
        eventsImported++;
      } else if (rec.type === 'checkpoint') {
        const data = rec.data as { source?: unknown; checkpoint?: Record<string, unknown> };
        if (data.source === 'execution-journal' && data.checkpoint) {
          const savedAt = typeof data.checkpoint.savedAt === 'string' ? data.checkpoint.savedAt : null;
          journalCheckpointSavedAt = savedAt;
          journalCheckpointFingerprint = savedAt ? `rebuilt-${savedAt}` : null;
        }
      }
    }
    if (!runId) continue;
    marker.runs[runId] = {
      sessionId: meta.sessionId,
      eventsImported,
      metaFingerprint: metaFp,
      journalCheckpointFingerprint,
      journalCheckpointSavedAt,
    };
  }
}

function runMetaFingerprint(meta: Record<string, unknown>): string {
  return fingerprint(
    JSON.stringify({
      status: meta.status ?? null,
      completedAt: meta.completedAt ?? null,
      summary: meta.summary ?? null,
    }),
  );
}

type JsonRead = { exists: boolean; ok: boolean; raw: string; value: unknown };

function readJsonFile(p: string): JsonRead {
  if (!fs.existsSync(p)) return { exists: false, ok: false, raw: '', value: null };
  let raw = '';
  try {
    raw = fs.readFileSync(p, 'utf-8');
    return { exists: true, ok: true, raw, value: JSON.parse(raw) };
  } catch {
    return { exists: true, ok: false, raw, value: null };
  }
}

interface ParsedEvents {
  events: Record<string, unknown>[];
  corruptLines: number;
  tornTail: boolean;
  raw: string;
}

function parseEventsFile(p: string): ParsedEvents {
  let raw = '';
  try {
    raw = fs.readFileSync(p, 'utf-8');
  } catch {
    return { events: [], corruptLines: 0, tornTail: false, raw: '' };
  }
  const events: Record<string, unknown>[] = [];
  let corruptLines = 0;
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        corruptLines++;
        continue;
      }
      events.push(parsed as Record<string, unknown>);
    } catch {
      corruptLines++;
    }
  }
  return { events, corruptLines, tornTail: raw.length > 0 && !raw.endsWith('\n'), raw };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function migrateLocked(store: SessionStore, projectKey: string, report: MigrationReport): MigrationReport {
  fs.mkdirSync(store.projectDir, { recursive: true });
  const marker = loadMarker(store, projectKey);
  const projectId = getSessionProjectId(projectKey);
  marker.projectId = projectId;

  const quarantine = (p: string, reason: string, fpSource: string): void => {
    const fp = fingerprint(fpSource);
    if (marker.quarantinedFingerprints[p] === fp) return;
    marker.quarantinedFingerprints[p] = fp;
    report.quarantined.push({ path: p, reason });
  };

  const appendCounted = (sessionId: string, type: string, data: Record<string, unknown>): void => {
    store.appendRecord(sessionId, type, data);
    report.recordsAppended++;
  };

  const createCounted = (opts: { kind: string; title?: string }): string => {
    const meta = store.createSession(opts);
    report.sessionsCreated++;
    return meta.sessionId;
  };

  migrateJournals(store, projectKey, marker, report, quarantine, appendCounted, createCounted);
  migrateLatestRuntimeCheckpoint(store, projectKey, marker, report, quarantine, appendCounted, createCounted);
  migrateJobLoopCheckpoints(store, marker, report, quarantine, appendCounted, createCounted);
  migrateProjectState(projectId, marker, report, quarantine, appendCounted, createCounted);

  marker.lastRunAt = new Date().toISOString();
  writeFileAtomic(markerPath(store), JSON.stringify(marker, null, 2));
  return report;
}

type AppendFn = (sessionId: string, type: string, data: Record<string, unknown>) => void;
type CreateFn = (opts: { kind: string; title?: string }) => string;
type QuarantineFn = (p: string, reason: string, fpSource: string) => void;

function migrateJournals(
  store: SessionStore,
  projectKey: string,
  marker: MigrationMarker,
  report: MigrationReport,
  quarantine: QuarantineFn,
  append: AppendFn,
  create: CreateFn,
): void {
  const roots = [
    { root: ExecutionJournal.runsRoot(), source: 'execution-journal' },
    { root: path.join(projectKey, '.codethon', 'runs'), source: 'execution-journal-legacy' },
  ];
  const seen = new Set<string>();
  for (const { root, source } of roots) {
    if (!fs.existsSync(root)) continue;
    let dirNames: string[];
    try {
      dirNames = fs.readdirSync(root).sort();
    } catch {
      continue;
    }
    for (const dirName of dirNames) {
      if (seen.has(dirName)) continue;
      const runDir = path.join(root, dirName);
      try {
        if (!fs.statSync(runDir).isDirectory()) continue;
      } catch {
        continue;
      }
      seen.add(dirName);
      migrateRun(runDir, dirName, source, store, projectKey, marker, report, quarantine, append, create);
    }
  }
}

function migrateRun(
  runDir: string,
  dirName: string,
  source: string,
  store: SessionStore,
  projectKey: string,
  marker: MigrationMarker,
  report: MigrationReport,
  quarantine: QuarantineFn,
  append: AppendFn,
  create: CreateFn,
): void {
  const metaPath = path.join(runDir, 'meta.json');
  const metaRead = readJsonFile(metaPath);
  if (!metaRead.exists) {
    quarantine(metaPath, 'missing meta.json', 'missing');
    return;
  }
  if (!metaRead.ok || !isPlainObject(metaRead.value)) {
    quarantine(metaPath, 'unreadable meta.json', metaRead.raw);
    return;
  }
  const meta = metaRead.value;
  if (typeof meta.cwd !== 'string' || typeof meta.runId !== 'string') {
    quarantine(metaPath, 'invalid meta.json (missing cwd/runId)', metaRead.raw);
    return;
  }
  if (canonicalProjectKey(meta.cwd) !== projectKey) {
    report.skippedOtherProjects++;
    return;
  }
  report.runsSeen++;

  let appendedForRun = 0;
  const appendForRun = (sessionId: string, type: string, data: Record<string, unknown>): void => {
    append(sessionId, type, data);
    appendedForRun++;
  };

  const existedBefore = !!marker.runs[dirName];
  let entry = marker.runs[dirName];
  if (!entry) {
    const sessionId = create({ kind: 'run', title: typeof meta.goal === 'string' ? meta.goal : undefined });
    entry = {
      sessionId,
      eventsImported: 0,
      metaFingerprint: '',
      journalCheckpointFingerprint: null,
      journalCheckpointSavedAt: null,
    };
    appendForRun(sessionId, 'run-meta', { source, runId: dirName, meta });
  }
  const metaFp = runMetaFingerprint(meta);
  if (existedBefore && entry.metaFingerprint !== metaFp) {
    appendForRun(entry.sessionId, 'run-meta', { source, runId: dirName, meta });
  }
  entry.metaFingerprint = metaFp;

  const eventsPath = path.join(runDir, 'events.jsonl');
  const parsed = parseEventsFile(eventsPath);
  if (parsed.corruptLines > 0) {
    quarantine(
      eventsPath,
      `${parsed.corruptLines} unreadable line(s)${parsed.tornTail ? ' (torn tail)' : ''}`,
      parsed.raw,
    );
  }
  if (parsed.events.length > entry.eventsImported) {
    for (const event of parsed.events.slice(entry.eventsImported)) {
      appendForRun(entry.sessionId, 'journal-event', { event });
    }
    entry.eventsImported = parsed.events.length;
  }

  const checkpointPath = path.join(runDir, 'checkpoint.json');
  const cpRead = readJsonFile(checkpointPath);
  if (cpRead.exists) {
    if (!cpRead.ok) {
      quarantine(checkpointPath, 'unreadable checkpoint.json', cpRead.raw);
    } else if (isPlainObject(cpRead.value)) {
      const fp = fingerprint(cpRead.raw);
      const savedAt = typeof cpRead.value.savedAt === 'string' ? cpRead.value.savedAt : null;
      const rebuiltMatch =
        entry.journalCheckpointFingerprint?.startsWith('rebuilt-') &&
        savedAt !== null &&
        entry.journalCheckpointFingerprint === `rebuilt-${savedAt}`;
      if (entry.journalCheckpointFingerprint !== fp && !rebuiltMatch) {
        appendForRun(entry.sessionId, 'checkpoint', { source: 'execution-journal', checkpoint: cpRead.value });
      }
      entry.journalCheckpointFingerprint = fp;
      entry.journalCheckpointSavedAt = savedAt;
    }
  }

  marker.runs[dirName] = entry;
  if (existedBefore && appendedForRun === 0) report.alreadyMigrated++;
}

function migrateLatestRuntimeCheckpoint(
  store: SessionStore,
  projectKey: string,
  marker: MigrationMarker,
  report: MigrationReport,
  quarantine: QuarantineFn,
  append: AppendFn,
  create: CreateFn,
): void {
  const p = path.join(getCodeThonHome(), 'latest-runtime-checkpoint.json');
  const read = readJsonFile(p);
  if (!read.exists) return;
  if (!read.ok || !isPlainObject(read.value)) {
    quarantine(p, 'unreadable latest-runtime-checkpoint.json', read.raw);
    return;
  }
  const payload = read.value;
  const fp = fingerprint(read.raw);
  const prev = marker.checkpointFiles['latest-runtime-checkpoint.json'];
  if (prev?.fingerprint === fp) return;

  const runId = typeof payload.runId === 'string' ? payload.runId : null;
  const runEntry = runId ? marker.runs[runId] : undefined;
  if (!runEntry) {
    // Attribute by the run's own meta in its journalDir when available.
    const journalDir = typeof payload.journalDir === 'string' ? payload.journalDir : null;
    let belongs = false;
    if (journalDir) {
      const runMeta = readJsonFile(path.join(journalDir, 'meta.json'));
      if (runMeta.ok && isPlainObject(runMeta.value) && typeof runMeta.value.cwd === 'string') {
        belongs = canonicalProjectKey(runMeta.value.cwd) === projectKey;
      }
    }
    if (!belongs) {
      report.skippedOtherProjects++;
      return;
    }
  }

  const savedAt = typeof payload.savedAt === 'string' ? payload.savedAt : null;
  if (runEntry && savedAt !== null && runEntry.journalCheckpointSavedAt === savedAt) {
    // AgentRuntime writes the identical payload to both stores; the
    // journal checkpoint record already carries it.
    marker.checkpointFiles['latest-runtime-checkpoint.json'] = { fingerprint: fp, sessionId: runEntry.sessionId };
    return;
  }

  let sessionId = runEntry?.sessionId ?? prev?.sessionId ?? null;
  if (!sessionId) {
    sessionId = create({ kind: 'checkpoint', title: typeof payload.goal === 'string' ? payload.goal : undefined });
  }
  append(sessionId, 'checkpoint', { source: 'latest-runtime-checkpoint', checkpoint: payload });
  marker.checkpointFiles['latest-runtime-checkpoint.json'] = { fingerprint: fp, sessionId };
}

function migrateJobLoopCheckpoints(
  store: SessionStore,
  marker: MigrationMarker,
  report: MigrationReport,
  quarantine: QuarantineFn,
  append: AppendFn,
  create: CreateFn,
): void {
  const dir = path.join(getCodeThonHome(), 'checkpoints');
  if (!fs.existsSync(dir)) return;
  const storeHash = path.basename(store.projectDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir).sort();
  } catch {
    return;
  }
  for (const name of names) {
    const m = /^execute-([0-9a-f]{16})\.json$/.exec(name);
    if (!m) continue;
    if (!storeHash.startsWith(m[1])) continue;
    const p = path.join(dir, name);
    const read = readJsonFile(p);
    if (!read.exists) continue;
    if (!read.ok || !isPlainObject(read.value)) {
      quarantine(p, 'unreadable JobLoop checkpoint', read.raw);
      continue;
    }
    const fp = fingerprint(read.raw);
    const prev = marker.checkpointFiles[name];
    if (prev?.fingerprint === fp) continue;
    const payload = read.value;
    let sessionId = prev?.sessionId ?? null;
    if (!sessionId) {
      sessionId = create({
        kind: 'execute-checkpoint',
        title: typeof payload.goal === 'string' ? payload.goal : undefined,
      });
    }
    append(sessionId, 'checkpoint', {
      source: 'jobloop-checkpoint',
      iteration: payload.iteration ?? null,
      goal: payload.goal ?? null,
      conversation: payload.conversation ?? null,
      projectContext: payload.projectContext ?? null,
      startTime: payload.startTime ?? null,
      checkpointTimestamp: payload.timestamp ?? null,
    });
    marker.checkpointFiles[name] = { fingerprint: fp, sessionId };
  }
}

function migrateProjectState(
  projectId: string | null,
  marker: MigrationMarker,
  report: MigrationReport,
  quarantine: QuarantineFn,
  append: AppendFn,
  create: CreateFn,
): void {
  if (!projectId) return;
  const p = path.join(getProjectsDir(), projectId, 'project.json');
  if (!fs.existsSync(p)) return;
  const state = loadProject(projectId);
  if (!state) {
    let raw = '';
    try {
      raw = fs.readFileSync(p, 'utf-8');
    } catch {
      /* counted below */
    }
    quarantine(p, 'unreadable project state', raw);
    return;
  }
  const fp = fingerprint(JSON.stringify(state));
  const prev = marker.projectState;
  if (prev && prev.projectId === projectId && prev.fingerprint === fp) return;
  let sessionId = prev?.projectId === projectId ? prev.sessionId : null;
  if (!sessionId) {
    const title =
      typeof state.name === 'string' && state.name
        ? state.name
        : typeof state.idea === 'string'
          ? state.idea
          : undefined;
    sessionId = create({ kind: 'project-state', title });
  }
  append(sessionId, 'project-state', { projectId, state: state as unknown as Record<string, unknown> });
  marker.projectState = { projectId, fingerprint: fp, sessionId };
}

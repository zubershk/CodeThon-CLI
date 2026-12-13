import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalProjectKey, getProjectsDir, setSessionProjectId } from '../src/utils/config';
import { ExecutionJournal } from '../src/journal/execution-journal';
import { migrateLegacyStores } from '../src/sessions/legacy-migration';
import { SessionStore } from '../src/sessions/session-store';

const suiteHome = process.env.CODETHON_HOME;
const suiteCwd = process.cwd();
const tempDirs: string[] = [];

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-migrate-home-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  return home;
}

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRepoDir(prefix = 'codethon-migrate-repo-'): string {
  const dir = makeDir(prefix);
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

function ev(id: string, message: string): string {
  return JSON.stringify({ id, timestamp: '2026-01-01T00:00:00.000Z', type: 'TASK_STARTED', message });
}

interface RunFixture {
  cwd: string;
  goal?: string;
  status?: string;
  summary?: string;
  events?: string[];
  rawEvents?: string;
  checkpoint?: Record<string, unknown> | string;
  corruptMeta?: boolean;
}

function writeRun(root: string, runId: string, opts: RunFixture): string {
  const dir = path.join(root, runId);
  fs.mkdirSync(dir, { recursive: true });
  const meta = {
    runId,
    goal: opts.goal ?? `goal-${runId}`,
    command: 'execute',
    cwd: opts.cwd,
    startedAt: '2026-01-01T00:00:00.000Z',
    status: opts.status ?? 'completed',
    completedAt: '2026-01-01T00:01:00.000Z',
    summary: opts.summary ?? `done ${runId}`,
  };
  fs.writeFileSync(
    path.join(dir, 'meta.json'),
    opts.corruptMeta ? '{bad json' : JSON.stringify(meta, null, 2),
    'utf-8',
  );
  const rawEvents = opts.rawEvents ?? ((opts.events ?? []).length ? (opts.events ?? []).join('\n') + '\n' : '');
  fs.writeFileSync(path.join(dir, 'events.jsonl'), rawEvents, 'utf-8');
  if (opts.checkpoint !== undefined) {
    fs.writeFileSync(
      path.join(dir, 'checkpoint.json'),
      typeof opts.checkpoint === 'string' ? opts.checkpoint : JSON.stringify(opts.checkpoint),
      'utf-8',
    );
  }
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

describe('legacy migration (#72)', () => {
  it('imports current-project journals, skips other projects, is idempotent, and imports deltas', () => {
    const home = makeHome();
    const repoA = makeRepoDir('codethon-migrate-a-');
    const repoB = makeRepoDir('codethon-migrate-b-');
    const runsRoot = path.join(home, 'runs');
    const runADir = writeRun(runsRoot, 'run-a', {
      cwd: repoA,
      goal: 'build A API_KEY=canary-title-9',
      events: [ev('1', 'started A'), ev('2', 'finished A')],
    });
    writeRun(runsRoot, 'run-b', { cwd: repoB, events: [ev('1', 'started B')] });

    const keyA = canonicalProjectKey(repoA);
    const report = migrateLegacyStores({ projectKey: keyA });
    expect(report.runsSeen).toBe(1);
    expect(report.skippedOtherProjects).toBe(1);
    expect(report.sessionsCreated).toBe(1);
    expect(report.recordsAppended).toBe(3);
    expect(report.quarantined).toEqual([]);

    const storeA = new SessionStore(keyA);
    const sessions = storeA.listSessions();
    expect(sessions).toHaveLength(1);
    expect(sessions[0].kind).toBe('run');
    // Title (from the journal goal) is redacted at store write time.
    expect(sessions[0].title).not.toContain('canary-title-9');
    expect(sessions[0].title).toContain('[REDACTED]');

    const loaded = storeA.loadSession(sessions[0].sessionId)!;
    expect(loaded.records.map((r) => r.type)).toEqual(['run-meta', 'journal-event', 'journal-event']);
    expect(loaded.records.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(loaded.records.slice(1).map((r) => (r.data.event as { message: string }).message)).toEqual([
      'started A',
      'finished A',
    ]);
    expect(loaded.meta.projectKey).toBe(keyA);

    // The other project's store is untouched.
    expect(new SessionStore(canonicalProjectKey(repoB)).listSessions()).toHaveLength(0);

    // Idempotent re-run: nothing new imported.
    const report2 = migrateLegacyStores({ projectKey: keyA });
    expect(report2.sessionsCreated).toBe(0);
    expect(report2.recordsAppended).toBe(0);
    expect(report2.alreadyMigrated).toBe(1);
    expect(storeA.loadSession(sessions[0].sessionId)!.records).toHaveLength(3);

    // Delta: the legacy run gained an event and a new summary.
    fs.appendFileSync(path.join(runADir, 'events.jsonl'), ev('3', 'later A') + '\n', 'utf-8');
    const metaPath = path.join(runADir, 'meta.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf-8'));
    meta.summary = 'done A2';
    fs.writeFileSync(metaPath, JSON.stringify(meta, null, 2), 'utf-8');

    const report3 = migrateLegacyStores({ projectKey: keyA });
    expect(report3.recordsAppended).toBe(2); // updated run-meta + one new event
    const after = storeA.loadSession(sessions[0].sessionId)!;
    expect(after.records).toHaveLength(5);
    expect(after.records.map((r) => r.seq)).toEqual([1, 2, 3, 4, 5]);
    expect(after.records[4].type).toBe('journal-event');
    expect((after.records[4].data.event as { message: string }).message).toBe('later A');
  });

  it('quarantines corrupt meta and torn/corrupt event lines by path without aborting', () => {
    const home = makeHome();
    const repo = makeRepoDir();
    const runsRoot = path.join(home, 'runs');
    writeRun(runsRoot, 'run-badmeta', { cwd: repo, corruptMeta: true, events: [ev('1', 'x')] });
    const rawEvents = [ev('1', 'good one'), '{bad line', ev('2', 'good two')].join('\n') + '\n' + '{"schema":1,"seq":9';
    writeRun(runsRoot, 'run-torn', { cwd: repo, rawEvents });

    const key = canonicalProjectKey(repo);
    const report = migrateLegacyStores({ projectKey: key });

    const byPath = new Map(report.quarantined.map((q) => [q.path, q.reason]));
    const badMetaPath = path.join(runsRoot, 'run-badmeta', 'meta.json');
    const tornEventsPath = path.join(runsRoot, 'run-torn', 'events.jsonl');
    expect(byPath.get(badMetaPath)).toContain('unreadable meta');
    expect(byPath.get(tornEventsPath)).toContain('2 unreadable');

    const store = new SessionStore(key);
    const sessions = store.listSessions();
    expect(sessions).toHaveLength(1);
    const loaded = store.loadSession(sessions[0].sessionId)!;
    expect(loaded.records.map((r) => r.type)).toEqual(['run-meta', 'journal-event', 'journal-event']);
    expect(loaded.records.slice(1).map((r) => (r.data.event as { message: string }).message)).toEqual([
      'good one',
      'good two',
    ]);

    // Same corrupt content is not reported twice.
    const report2 = migrateLegacyStores({ projectKey: key });
    expect(report2.quarantined).toEqual([]);
    expect(report2.recordsAppended).toBe(0);
  });

  it('imports legacy-root journals, dedupes by run id (new root wins), and deletes nothing', () => {
    const home = makeHome();
    const repo = makeRepoDir();
    const legacyRoot = path.join(repo, '.codethon', 'runs');
    const legacyDir = writeRun(legacyRoot, 'legacy-1', { cwd: repo, events: [ev('1', 'legacy only')] });
    writeRun(path.join(home, 'runs'), 'legacy-1', {
      cwd: repo,
      events: [ev('1', 'newroot one'), ev('2', 'newroot two')],
    });
    writeRun(path.join(home, 'runs'), 'new-1', { cwd: repo, events: [ev('1', 'new run')] });

    const key = canonicalProjectKey(repo);
    const report = migrateLegacyStores({ projectKey: key });
    expect(report.sessionsCreated).toBe(2);

    const store = new SessionStore(key);
    const byTitle = new Map(store.listSessions().map((m) => [m.title, m]));
    const shared = store.loadSession(byTitle.get('goal-legacy-1')!.sessionId)!;
    const messages = shared.records
      .filter((r) => r.type === 'journal-event')
      .map((r) => (r.data.event as { message: string }).message);
    expect(messages).toEqual(['newroot one', 'newroot two']);

    // Legacy read paths still work and legacy files are untouched.
    const listed = ExecutionJournal.list(repo);
    expect(listed.some((r) => r.runId === 'new-1')).toBe(true);
    expect(ExecutionJournal.readEvents(repo, 'legacy-1')).toHaveLength(2);
    expect(fs.existsSync(path.join(legacyDir, 'meta.json'))).toBe(true);
    expect(fs.existsSync(path.join(legacyDir, 'events.jsonl'))).toBe(true);
  });

  it('imports journal checkpoints and dedupes the identical latest-runtime checkpoint', () => {
    const home = makeHome();
    const repo = makeRepoDir();
    const runsRoot = path.join(home, 'runs');
    const checkpoint = {
      runId: 'run-cp',
      goal: 'checkpointed goal',
      state: 'PLANNING',
      savedAt: '2026-01-01T00:00:30.000Z',
      journalDir: path.join(runsRoot, 'run-cp'),
      data: { iteration: 2 },
    };
    writeRun(runsRoot, 'run-cp', { cwd: repo, events: [ev('1', 'started')], checkpoint });
    fs.writeFileSync(path.join(home, 'latest-runtime-checkpoint.json'), JSON.stringify(checkpoint), 'utf-8');

    const key = canonicalProjectKey(repo);
    migrateLegacyStores({ projectKey: key });

    const store = new SessionStore(key);
    const session = store.listSessions().find((m) => m.kind === 'run')!;
    let loaded = store.loadSession(session.sessionId)!;
    const checkpointRecords = loaded.records.filter((r) => r.type === 'checkpoint');
    expect(checkpointRecords).toHaveLength(1);
    expect(checkpointRecords[0].data.source).toBe('execution-journal');

    // A newer latest-runtime checkpoint (different savedAt) appends once.
    const newer = { ...checkpoint, state: 'TOOL_RUNNING', savedAt: '2026-01-01T00:02:00.000Z' };
    fs.writeFileSync(path.join(home, 'latest-runtime-checkpoint.json'), JSON.stringify(newer), 'utf-8');
    const report2 = migrateLegacyStores({ projectKey: key });
    expect(report2.recordsAppended).toBe(1);
    loaded = store.loadSession(session.sessionId)!;
    const after = loaded.records.filter((r) => r.type === 'checkpoint');
    expect(after).toHaveLength(2);
    expect(after[1].data.source).toBe('latest-runtime-checkpoint');

    // Unchanged content: no duplicate append on re-run.
    const report3 = migrateLegacyStores({ projectKey: key });
    expect(report3.recordsAppended).toBe(0);
  });

  it('creates a standalone checkpoint session for an orphaned latest-runtime checkpoint', () => {
    const home = makeHome();
    const repoA = makeRepoDir('codethon-migrate-orphan-a-');
    const repoB = makeRepoDir('codethon-migrate-orphan-b-');
    // Same run id in the new root (other project wins discovery there) and
    // in repoA's legacy root; only the latest-runtime checkpoint (pointing
    // at repoA's journalDir) is attributable to repoA.
    writeRun(path.join(home, 'runs'), 'shared-1', { cwd: repoB, events: [ev('1', 'b')] });
    const legacyDir = writeRun(path.join(repoA, '.codethon', 'runs'), 'shared-1', {
      cwd: repoA,
      events: [ev('1', 'a')],
    });
    fs.writeFileSync(
      path.join(home, 'latest-runtime-checkpoint.json'),
      JSON.stringify({
        runId: 'shared-1',
        goal: 'orphan goal',
        state: 'PLANNING',
        savedAt: '2026-01-01T00:03:00.000Z',
        journalDir: legacyDir,
        data: {},
      }),
      'utf-8',
    );

    const keyA = canonicalProjectKey(repoA);
    const report = migrateLegacyStores({ projectKey: keyA });
    expect(report.skippedOtherProjects).toBeGreaterThanOrEqual(1);

    const store = new SessionStore(keyA);
    const orphan = store.listSessions().find((m) => m.kind === 'checkpoint');
    expect(orphan).toBeDefined();
    expect(orphan!.title).toBe('orphan goal');
    const loaded = store.loadSession(orphan!.sessionId)!;
    expect(loaded.records).toHaveLength(1);
    expect(loaded.records[0].type).toBe('checkpoint');
    expect(loaded.records[0].data.source).toBe('latest-runtime-checkpoint');
  });

  it('imports JobLoop checkpoints matched by project hash, with redaction, ignoring other projects', () => {
    const home = makeHome();
    const repo = makeRepoDir();
    const key = canonicalProjectKey(repo);
    const hashFor = (k: string) => crypto.createHash('sha256').update(k).digest('hex').slice(0, 16);
    const cpDir = path.join(home, 'checkpoints');
    fs.mkdirSync(cpDir, { recursive: true });
    fs.writeFileSync(
      path.join(cpDir, `execute-${hashFor(key)}.json`),
      JSON.stringify({
        iteration: 3,
        goal: 'finish feature',
        conversation: [
          { role: 'user', content: 'API_KEY=canary-jobloop-1' },
          { role: 'assistant', content: 'working on it' },
        ],
        projectContext: 'ctx',
        startTime: 123,
        timestamp: 999,
      }),
      'utf-8',
    );
    const otherKey = canonicalProjectKey(makeRepoDir('codethon-migrate-other-'));
    fs.writeFileSync(
      path.join(cpDir, `execute-${hashFor(otherKey)}.json`),
      JSON.stringify({
        iteration: 1,
        goal: 'other project',
        conversation: [],
        projectContext: '',
        startTime: 1,
        timestamp: 2,
      }),
      'utf-8',
    );

    const report = migrateLegacyStores({ projectKey: key });
    expect(report.sessionsCreated).toBe(1);

    const store = new SessionStore(key);
    const session = store.listSessions().find((m) => m.kind === 'execute-checkpoint')!;
    expect(session).toBeDefined();
    expect(session.title).toBe('finish feature');
    const loaded = store.loadSession(session.sessionId)!;
    expect(loaded.records).toHaveLength(1);
    expect(loaded.records[0].type).toBe('checkpoint');
    expect(loaded.records[0].data.source).toBe('jobloop-checkpoint');
    expect(JSON.stringify(loaded.records)).not.toContain('canary-jobloop-1');

    const report2 = migrateLegacyStores({ projectKey: key });
    expect(report2.recordsAppended).toBe(0);
    expect(report2.sessionsCreated).toBe(0);
  });

  it('links and snapshots project.json state, updating only on change', () => {
    makeHome();
    const repo = makeRepoDir();
    setSessionProjectId('uuid-proj-1', repo);
    const projectDir = path.join(getProjectsDir(), 'uuid-proj-1');
    fs.mkdirSync(projectDir, { recursive: true });
    const projectFile = path.join(projectDir, 'project.json');
    const writeProject = (name: string) =>
      fs.writeFileSync(
        projectFile,
        JSON.stringify({
          id: 'uuid-proj-1',
          name,
          idea: 'demo idea',
          stack: 'node',
          sprintPhase: 'ideation',
        }),
        'utf-8',
      );
    writeProject('DemoApp');

    const key = canonicalProjectKey(repo);
    const report = migrateLegacyStores({ projectKey: key });
    expect(report.sessionsCreated).toBe(1);

    const store = new SessionStore(key);
    const session = store.listSessions().find((m) => m.kind === 'project-state')!;
    expect(session).toBeDefined();
    const loaded = store.loadSession(session.sessionId)!;
    expect(loaded.records).toHaveLength(1);
    expect(loaded.records[0].type).toBe('project-state');
    expect((loaded.records[0].data.state as { name: string }).name).toBe('DemoApp');

    const marker = JSON.parse(fs.readFileSync(path.join(store.projectDir, '.legacy-migration.json'), 'utf-8'));
    expect(marker.projectId).toBe('uuid-proj-1');
    expect(marker.projectState.sessionId).toBe(session.sessionId);

    const report2 = migrateLegacyStores({ projectKey: key });
    expect(report2.recordsAppended).toBe(0);

    writeProject('DemoApp2');
    const report3 = migrateLegacyStores({ projectKey: key });
    expect(report3.recordsAppended).toBe(1);
    const after = store.loadSession(session.sessionId)!;
    expect(after.records).toHaveLength(2);
    expect((after.records[1].data.state as { name: string }).name).toBe('DemoApp2');
  });

  it('rebuilds the marker from the store when the marker file is lost (no duplicates)', () => {
    const home = makeHome();
    const repo = makeRepoDir();
    writeRun(path.join(home, 'runs'), 'run-rebuild', {
      cwd: repo,
      events: [ev('1', 'one'), ev('2', 'two')],
      checkpoint: { runId: 'run-rebuild', savedAt: '2026-01-01T00:00:30.000Z', data: {} },
    });

    const key = canonicalProjectKey(repo);
    migrateLegacyStores({ projectKey: key });
    const store = new SessionStore(key);
    const before = store.loadSession(store.listSessions()[0].sessionId)!;
    expect(before.records).toHaveLength(4); // run-meta + 2 events + checkpoint

    fs.unlinkSync(path.join(store.projectDir, '.legacy-migration.json'));
    const report = migrateLegacyStores({ projectKey: key });
    expect(report.sessionsCreated).toBe(0);
    expect(report.recordsAppended).toBe(0);
    expect(store.listSessions()).toHaveLength(1);
    expect(store.loadSession(before.meta.sessionId)!.records).toHaveLength(4);
  });

  it('is a no-op on a fresh home with no legacy state', () => {
    const home = makeHome();
    const repo = makeRepoDir();
    const key = canonicalProjectKey(repo);
    const report = migrateLegacyStores({ projectKey: key });
    expect(report).toMatchObject({
      sessionsCreated: 0,
      recordsAppended: 0,
      runsSeen: 0,
      alreadyMigrated: 0,
      skippedOtherProjects: 0,
      quarantined: [],
    });
    const store = new SessionStore(key);
    expect(store.listSessions()).toEqual([]);
    expect(fs.existsSync(path.join(store.projectDir, '.legacy-migration.json'))).toBe(true);
    expect(fs.existsSync(path.join(home, 'runs'))).toBe(false);
  });
});

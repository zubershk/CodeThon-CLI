import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { pathToFileURL } from 'url';
import { afterEach, describe, expect, it } from 'vitest';
import { canonicalProjectKey } from '../src/utils/config';
import { SessionStore, summarizeStoreHealth } from '../src/sessions/session-store';

const suiteHome = process.env.CODETHON_HOME;
const suiteCwd = process.cwd();
const tempDirs: string[] = [];

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-store-home-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  return home;
}

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRepoDir(prefix = 'codethon-store-repo-'): string {
  const dir = makeDir(prefix);
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

function eventsFile(store: SessionStore, sessionId: string): string {
  return path.join(store.projectDir, `${sessionId}.events.jsonl`);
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

describe('SessionStore core (#71)', () => {
  it('creates, appends, and loads a session with schema-stamped sequenced records', () => {
    const home = makeHome();
    const store = new SessionStore('proj-key-a');
    const meta = store.createSession({ kind: 'repl', title: 'hello' });

    expect(meta.schema).toBe(1);
    expect(meta.projectKey).toBe('proj-key-a');
    expect(meta.status).toBe('open');
    expect(meta.lastSeq).toBe(0);
    expect(meta.kind).toBe('repl');
    expect(store.projectDir.startsWith(path.join(home, 'sessions'))).toBe(true);
    expect(fs.existsSync(path.join(store.projectDir, `${meta.sessionId}.meta.json`))).toBe(true);
    expect(fs.existsSync(eventsFile(store, meta.sessionId))).toBe(true);

    const r1 = store.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'API_KEY=canary-123456' });
    const r2 = store.appendRecord(meta.sessionId, 'usage', { promptTokens: 3, completionTokens: 2 });
    expect(r1.seq).toBe(1);
    expect(r2.seq).toBe(2);
    expect(r1.schema).toBe(1);

    const loaded = store.loadSession(meta.sessionId);
    expect(loaded).not.toBeNull();
    expect(loaded!.records.map((r) => r.seq)).toEqual([1, 2]);
    expect(loaded!.records.map((r) => r.schema)).toEqual([1, 1]);
    expect(loaded!.meta.lastSeq).toBe(2);
    expect(loaded!.corruptLines).toBe(0);
    expect(loaded!.tornTail).toBe(false);
    // Secrets are redacted at write time, defence in depth.
    const content = (loaded!.records[0].data as { content: string }).content;
    expect(content).not.toContain('canary-123456');
    expect(content).toContain('[REDACTED]');
  });

  it('persists across store instances (restart) under the same project key', () => {
    makeHome();
    const first = new SessionStore('proj-key-restart');
    const meta = first.createSession({ kind: 'repl' });
    first.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'remember this' });
    first.appendRecord(meta.sessionId, 'message', { role: 'assistant', content: 'noted' });

    const second = new SessionStore('proj-key-restart');
    const loaded = second.loadSession(meta.sessionId);
    expect(loaded!.records).toHaveLength(2);
    expect((loaded!.records[0].data as { content: string }).content).toBe('remember this');
    expect(second.listSessions().map((m) => m.sessionId)).toEqual([meta.sessionId]);
  });

  it('namespaces sessions per project key', () => {
    makeHome();
    const a = new SessionStore('proj-key-alpha');
    const b = new SessionStore('proj-key-beta');
    const ma = a.createSession({ kind: 'repl' });
    const mb = b.createSession({ kind: 'repl' });

    expect(a.projectDir).not.toBe(b.projectDir);
    expect(a.listSessions().map((m) => m.sessionId)).toEqual([ma.sessionId]);
    expect(b.listSessions().map((m) => m.sessionId)).toEqual([mb.sessionId]);
    expect(a.loadSession(mb.sessionId)).toBeNull();
  });

  it('quarantines a torn tail and recovers appending after it', () => {
    makeHome();
    const store = new SessionStore('proj-key-torn');
    const meta = store.createSession();
    store.appendRecord(meta.sessionId, 'message', { content: 'one' });
    store.appendRecord(meta.sessionId, 'message', { content: 'two' });

    // Simulate a crash mid-write: partial JSON, no trailing newline.
    fs.appendFileSync(eventsFile(store, meta.sessionId), '{"schema":1,"seq":3,"type":"mess', 'utf-8');

    const torn = store.loadSession(meta.sessionId);
    expect(torn!.records.map((r) => (r.data as { content: string }).content)).toEqual(['one', 'two']);
    expect(torn!.corruptLines).toBe(1);
    expect(torn!.tornTail).toBe(true);

    const r3 = store.appendRecord(meta.sessionId, 'message', { content: 'three' });
    expect(r3.seq).toBe(3);

    const recovered = store.loadSession(meta.sessionId);
    expect(recovered!.records.map((r) => (r.data as { content: string }).content)).toEqual(['one', 'two', 'three']);
    expect(recovered!.records.map((r) => r.seq)).toEqual([1, 2, 3]);
    expect(recovered!.corruptLines).toBe(1);
    expect(recovered!.tornTail).toBe(false);
  });

  it('skips mid-file corrupt and wrong-schema lines without losing valid records', () => {
    makeHome();
    const store = new SessionStore('proj-key-corrupt');
    const meta = store.createSession();
    store.appendRecord(meta.sessionId, 'message', { content: 'a' });
    store.appendRecord(meta.sessionId, 'message', { content: 'b' });

    const [l1, l2] = fs.readFileSync(eventsFile(store, meta.sessionId), 'utf-8').trim().split('\n');
    const wrongSchema = JSON.stringify({
      schema: 2,
      seq: 3,
      ts: '2026-01-01T00:00:00.000Z',
      type: 'message',
      data: {},
    });
    const missingSeq = JSON.stringify({ schema: 1, ts: '2026-01-01T00:00:00.000Z', type: 'message', data: {} });
    fs.writeFileSync(
      eventsFile(store, meta.sessionId),
      [l1, '{not json', l2, wrongSchema, missingSeq].join('\n') + '\n',
      'utf-8',
    );

    const loaded = store.loadSession(meta.sessionId);
    expect(loaded!.records.map((r) => (r.data as { content: string }).content)).toEqual(['a', 'b']);
    expect(loaded!.corruptLines).toBe(3);
    expect(loaded!.tornTail).toBe(false);
  });

  it('tolerates corrupt meta files in listing and returns null for missing sessions', () => {
    makeHome();
    const store = new SessionStore('proj-key-listing');
    const good = store.createSession({ title: 'good' });
    const bad = store.createSession({ title: 'bad' });
    fs.writeFileSync(path.join(store.projectDir, `${bad.sessionId}.meta.json`), '{corrupt', 'utf-8');

    expect(store.listSessions().map((m) => m.sessionId)).toEqual([good.sessionId]);
    expect(store.loadSession(bad.sessionId)).toBeNull();
    expect(store.loadSession('does-not-exist')).toBeNull();
    expect(() => store.appendRecord('does-not-exist', 'message', {})).toThrow(/not found/);
  });

  it('enforces the lock against a fresh foreign holder and recovers a stale lock', () => {
    makeHome();
    const store = new SessionStore('proj-key-lock', { staleLockMs: 1000, lockTimeoutMs: 150 });
    const meta = store.createSession();
    store.appendRecord(meta.sessionId, 'message', { content: 'first' });

    const lockPath = path.join(store.projectDir, `${meta.sessionId}.lock`);
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, token: 'foreign', acquiredAt: new Date().toISOString() }),
      'utf-8',
    );
    expect(() => store.appendRecord(meta.sessionId, 'message', { content: 'blocked' })).toThrow(/timed out.*lock/i);
    // A timed-out waiter never deletes the holder's lock.
    expect(fs.existsSync(lockPath)).toBe(true);

    // Age the lock past the stale threshold: next append recovers it.
    const stale = new Date(Date.now() - 10_000);
    fs.utimesSync(lockPath, stale, stale);
    const r2 = store.appendRecord(meta.sessionId, 'message', { content: 'second' });
    expect(r2.seq).toBe(2);
    expect(fs.existsSync(lockPath)).toBe(false);

    // An error inside the critical section still releases the lock.
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => store.appendRecord(meta.sessionId, 'message', circular)).toThrow();
    expect(fs.existsSync(lockPath)).toBe(false);
    const r3 = store.appendRecord(meta.sessionId, 'message', { content: 'third' });
    expect(r3.seq).toBe(3);
  });

  it('updates only mutable meta fields', () => {
    makeHome();
    const store = new SessionStore('proj-key-meta');
    const meta = store.createSession({ title: 'before' });
    store.appendRecord(meta.sessionId, 'message', { content: 'x' });

    const updated = store.updateMeta(meta.sessionId, { status: 'completed', title: 'after' });
    expect(updated.status).toBe('completed');
    expect(updated.title).toBe('after');
    expect(updated.sessionId).toBe(meta.sessionId);
    expect(updated.lastSeq).toBe(1);

    // Protected fields are not patchable even via a runtime cast.
    const sneaky = store.updateMeta(meta.sessionId, { sessionId: 'hacked', lastSeq: 99 } as never);
    expect(sneaky.sessionId).toBe(meta.sessionId);
    expect(sneaky.lastSeq).toBe(1);
    expect(store.loadSession(meta.sessionId)!.meta.status).toBe('completed');
  });

  it('defaults to the canonical project key of the cwd worktree (#70 integration)', () => {
    makeHome();
    const repo = makeRepoDir();
    const sub = path.join(repo, 'packages', 'cli');
    fs.mkdirSync(sub, { recursive: true });
    process.chdir(sub);
    try {
      const store = new SessionStore();
      expect(store.projectKey).toBe(fs.realpathSync(repo));
      const meta = store.createSession({ kind: 'repl' });
      const viaExplicit = new SessionStore(canonicalProjectKey(repo));
      expect(viaExplicit.listSessions().map((m) => m.sessionId)).toContain(meta.sessionId);
    } finally {
      process.chdir(suiteCwd);
    }
  });

  it('serializes two concurrent writer processes without interleaved corruption', async (ctx) => {
    const home = makeHome();
    const key = 'proj-key-concurrent';
    const store = new SessionStore(key);
    const meta = store.createSession({ kind: 'test' });

    const viteNodeEntry = path.join(process.cwd(), 'node_modules', 'vite-node', 'vite-node.mjs');
    if (!fs.existsSync(viteNodeEntry)) {
      if (typeof ctx?.skip === 'function') ctx.skip();
      return;
    }
    const storeUrl = pathToFileURL(path.join(process.cwd(), 'src', 'sessions', 'session-store.ts')).href;
    const scriptPath = path.join(home, 'writer.ts');
    fs.writeFileSync(
      scriptPath,
      [
        `import { SessionStore } from '${storeUrl}';`,
        'const home = process.argv[2];',
        'const key = process.argv[3];',
        'const sessionId = process.argv[4];',
        'const prefix = process.argv[5];',
        "const count = Number(process.argv[6] || '20');",
        'process.env.CODETHON_HOME = home;',
        'const store = new SessionStore(key);',
        "for (let i = 0; i < count; i++) store.appendRecord(sessionId, 'message', { content: prefix + '-' + i });",
        '',
      ].join('\n'),
      'utf-8',
    );

    const runWriter = (prefix: string) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(process.execPath, [viteNodeEntry, scriptPath, home, key, meta.sessionId, prefix, '20'], {
          env: { ...process.env, CODETHON_HOME: home },
        });
        let stderr = '';
        child.stderr?.on('data', (d) => {
          stderr += String(d);
        });
        child.stdout?.on('data', () => {
          /* drain */
        });
        child.on('error', reject);
        child.on('close', (code) =>
          code === 0 ? resolve() : reject(new Error(`writer ${prefix} exited ${code}: ${stderr.slice(-600)}`)),
        );
      });

    await Promise.all([runWriter('A'), runWriter('B')]);

    const loaded = store.loadSession(meta.sessionId);
    expect(loaded!.corruptLines).toBe(0);
    expect(loaded!.records).toHaveLength(40);
    const seqs = loaded!.records.map((r) => r.seq).sort((a, b) => a - b);
    expect(seqs).toEqual(Array.from({ length: 40 }, (_, i) => i + 1));
    const contents = new Set(loaded!.records.map((r) => (r.data as { content: string }).content));
    expect(contents.size).toBe(40);
    for (let i = 0; i < 20; i++) {
      expect(contents.has(`A-${i}`)).toBe(true);
      expect(contents.has(`B-${i}`)).toBe(true);
    }
  }, 120_000);
});

describe('SessionStore.forkSession (#77)', () => {
  it('copies the full record sequence into a new session without touching the source', () => {
    makeHome();
    const store = new SessionStore('proj-key-fork');
    const src = store.createSession({ kind: 'repl', title: 'original title' });
    store.appendRecord(src.sessionId, 'message', { role: 'user', content: 'one' });
    store.appendRecord(src.sessionId, 'message', { role: 'assistant', content: 'two' });
    store.appendRecord(src.sessionId, 'usage', { promptTokens: 3 });

    const fork = store.forkSession(src.sessionId);

    expect(fork.sessionId).not.toBe(src.sessionId);
    expect(fork.kind).toBe('repl');
    expect(fork.title).toBe('original title');
    const forkLoaded = store.loadSession(fork.sessionId)!;
    expect(forkLoaded.records.map((r) => r.type)).toEqual(['message', 'message', 'usage']);
    expect(forkLoaded.records.map((r) => r.seq)).toEqual([1, 2, 3]);

    // Writes to the fork do not leak into the source.
    store.appendRecord(fork.sessionId, 'message', { role: 'user', content: 'fork only' });
    expect(store.loadSession(src.sessionId)!.records).toHaveLength(3);
    expect(store.loadSession(fork.sessionId)!.records).toHaveLength(4);
  });

  it('forks at a message boundary (uptoSeq) and clamps beyond the tail', () => {
    makeHome();
    const store = new SessionStore('proj-key-fork-boundary');
    const src = store.createSession({ kind: 'repl' });
    for (const content of ['m1', 'm2', 'm3', 'm4']) {
      store.appendRecord(src.sessionId, 'message', { role: 'user', content });
    }

    const partial = store.forkSession(src.sessionId, { uptoSeq: 2 });
    const partialLoaded = store.loadSession(partial.sessionId)!;
    expect(partialLoaded.records.map((r) => (r.data as { content: string }).content)).toEqual(['m1', 'm2']);

    const clamped = store.forkSession(src.sessionId, { uptoSeq: 999 });
    expect(store.loadSession(clamped.sessionId)!.records).toHaveLength(4);
  });

  it('throws for an unknown source session', () => {
    makeHome();
    const store = new SessionStore('proj-key-fork-missing');
    expect(() => store.forkSession('no-such-session')).toThrow(/not found/);
  });
});

describe('SessionStore prune + health (#79)', () => {
  const ageSession = (store: SessionStore, id: string, updatedAt: string): void => {
    const p = path.join(store.projectDir, `${id}.meta.json`);
    const meta = JSON.parse(fs.readFileSync(p, 'utf-8'));
    meta.updatedAt = updatedAt;
    fs.writeFileSync(p, JSON.stringify(meta, null, 2), 'utf-8');
  };
  const daysAgo = (days: number): string => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();

  it('dry-run reports aged terminal candidates without deleting; open sessions are never candidates', () => {
    makeHome();
    const store = new SessionStore('proj-prune-age');
    const old = store.createSession({ kind: 'run' });
    store.appendRecord(old.sessionId, 'message', { role: 'user', content: 'old' });
    store.updateMeta(old.sessionId, { status: 'completed' });
    ageSession(store, old.sessionId, daysAgo(100));
    const recent = store.createSession({ kind: 'run' });
    store.updateMeta(recent.sessionId, { status: 'completed' });
    const openOld = store.createSession({ kind: 'repl' });
    ageSession(store, openOld.sessionId, daysAgo(200));

    const dry = store.pruneSessions({ dryRun: true });
    expect(dry.candidates).toEqual([old.sessionId]);
    expect(dry.removed).toEqual([]);
    expect(dry.keptActive).toBe(1);
    expect(dry.total).toBe(3);
    expect(store.listSessions()).toHaveLength(3);

    const real = store.pruneSessions();
    expect(real.removed).toEqual([old.sessionId]);
    expect(
      store
        .listSessions()
        .map((m) => m.sessionId)
        .sort(),
    ).toEqual([openOld.sessionId, recent.sessionId].sort());
    expect(fs.existsSync(path.join(store.projectDir, `${old.sessionId}.meta.json`))).toBe(false);
  });

  it('count cap prunes oldest terminal sessions first', () => {
    makeHome();
    const store = new SessionStore('proj-prune-count');
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) {
      const s = store.createSession({ kind: 'run' });
      store.updateMeta(s.sessionId, { status: 'completed' });
      ageSession(store, s.sessionId, daysAgo(10 - i)); // ids[0] oldest ... ids[4] newest
      ids.push(s.sessionId);
    }

    const report = store.pruneSessions({ maxAgeMs: 365 * 24 * 60 * 60 * 1000, maxCount: 3 });
    expect(report.removed).toEqual([ids[0], ids[1]]);
    expect(
      store
        .listSessions()
        .map((m) => m.sessionId)
        .sort(),
    ).toEqual([ids[2], ids[3], ids[4]].sort());
  });

  it('summarizeStoreHealth counts corrupt meta/lines, torn tails, stale locks, migration, and prune candidates', () => {
    makeHome();
    const store = new SessionStore('proj-health');
    const done = store.createSession({ kind: 'run' });
    store.appendRecord(done.sessionId, 'message', { role: 'user', content: 'q' });
    store.updateMeta(done.sessionId, { status: 'completed' });
    ageSession(store, done.sessionId, daysAgo(100));

    const torn = store.createSession({ kind: 'repl' });
    store.appendRecord(torn.sessionId, 'message', { role: 'user', content: 'live' });
    fs.appendFileSync(
      path.join(store.projectDir, `${torn.sessionId}.events.jsonl`),
      '{"schema":1,"seq":99,"type":"mess',
      'utf-8',
    );

    fs.writeFileSync(path.join(store.projectDir, 'bad-meta.meta.json'), '{bad', 'utf-8');
    const lockPath = path.join(store.projectDir, 'orphan.lock');
    fs.writeFileSync(lockPath, '{"token":"stale"}', 'utf-8');
    const staleTime = new Date(Date.now() - 60_000);
    fs.utimesSync(lockPath, staleTime, staleTime);
    fs.writeFileSync(
      path.join(store.projectDir, '.legacy-migration.json'),
      JSON.stringify({ schema: 1, lastRunAt: '2026-01-01T00:00:00.000Z', runs: { a: {}, b: {} } }),
      'utf-8',
    );

    const health = summarizeStoreHealth(store);
    expect(health.total).toBe(2);
    expect(health.byStatus).toEqual({ completed: 1, open: 1 });
    expect(health.corruptMetaFiles).toBe(1);
    expect(health.corruptEventLines).toBeGreaterThanOrEqual(1);
    expect(health.tornTailSessions).toBe(1);
    expect(health.locks).toEqual({ total: 1, stale: 1 });
    expect(health.migration).toEqual({ lastRunAt: '2026-01-01T00:00:00.000Z', runsTracked: 2 });
    expect(health.pruneCandidates).toBe(1);
  });
});

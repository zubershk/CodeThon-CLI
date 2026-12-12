import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ExecutionJournal } from '../src/journal/execution-journal';
import { CheckpointStore } from '../src/checkpoints/checkpoint-store';
import { writeFileAtomic } from '../src/utils/file-utils';
import { getSessionProjectId, setSessionProjectId } from '../src/utils/config';

let cwd: string;
const originalHome = process.env.CODETHON_HOME;

beforeAll(() => {
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-corruption-'));
});

afterAll(() => {
  fs.rmSync(cwd, { recursive: true, force: true });
});

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = originalHome;
});

function writeRun(runId: string, meta: string, events: string): void {
  const dir = path.join(cwd, '.codethon', 'runs', runId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'meta.json'), meta, 'utf-8');
  fs.writeFileSync(path.join(dir, 'events.jsonl'), events, 'utf-8');
}

const goodMeta = (runId: string, startedAt: string) => JSON.stringify({
  runId, goal: 'g', command: 'execute', cwd, startedAt, status: 'completed',
});
const goodEvent = (id: string) => JSON.stringify({
  id, runId: 'x', timestamp: '2026-01-01T00:00:00.000Z', type: 'TASK_STARTED', message: 'started',
});

describe('ExecutionJournal corruption tolerance', () => {
  it('list() skips a corrupt meta.json instead of throwing', () => {
    writeRun('run-good', goodMeta('run-good', '2026-01-02T00:00:00.000Z'), `${goodEvent('1')}\n`);
    writeRun('run-bad-meta', '{not json', `${goodEvent('2')}\n`);

    const runs = ExecutionJournal.list(cwd);

    expect(runs.map(r => r.runId)).toEqual(['run-good']);
    expect(console.error).toHaveBeenCalled();
  });

  it('readEvents() skips a torn final line and returns the valid events', () => {
    writeRun('run-torn', goodMeta('run-torn', '2026-01-03T00:00:00.000Z'), `${goodEvent('1')}\n{"id":"2","runId":"x","timesta`);

    const events = ExecutionJournal.readEvents(cwd, 'run-torn');

    expect(events).toHaveLength(1);
    expect(events[0].id).toBe('1');
  });
});

describe('CheckpointStore corruption tolerance', () => {
  it('loadLatest() returns null instead of throwing on corrupt JSON', () => {
    const store = new CheckpointStore(cwd);
    const file = path.join(cwd, '.codethon', 'latest-runtime-checkpoint.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{corrupt', 'utf-8');
    expect(store.loadLatest()).toBeNull();
  });
});

describe('sessions.json corruption', () => {
  it('backs up the corrupt file before the next save discards its mappings', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-sessions-'));
    try {
      process.env.CODETHON_HOME = home;
      fs.writeFileSync(path.join(home, 'sessions.json'), '{corrupt', 'utf-8');

      setSessionProjectId('proj-1', '/fake/repo');

      expect(fs.existsSync(path.join(home, 'sessions.json.corrupt'))).toBe(true);
      expect(fs.readFileSync(path.join(home, 'sessions.json.corrupt'), 'utf-8')).toBe('{corrupt');
      expect(getSessionProjectId('/fake/repo')).toBe('proj-1');
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('writeFileAtomic', () => {
  it('writes, overwrites atomically, and leaves no temp files', () => {
    const file = path.join(cwd, 'atomic', 'data.json');
    writeFileAtomic(file, '{"v":1}');
    expect(fs.readFileSync(file, 'utf-8')).toBe('{"v":1}');
    writeFileAtomic(file, '{"v":2}');
    expect(fs.readFileSync(file, 'utf-8')).toBe('{"v":2}');
    const leftovers = fs.readdirSync(path.dirname(file)).filter(name => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });
});

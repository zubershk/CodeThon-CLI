import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { SessionStore, type LoadedSession } from '../src/sessions/session-store';
import { buildTranscript, formatTranscriptJson, formatTranscriptMarkdown } from '../src/sessions/transcript-export';
import { sessionsCommand, sessionsExportCommand, parseExportArgs } from '../src/commands/sessions';

const TS = '2026-01-01T00:00:00.000Z';
const TS2 = '2026-01-01T00:01:05.000Z';

function fixture(): LoadedSession {
  return {
    meta: {
      schema: 1,
      sessionId: '2026-01-01T00-00-00-000Z-a1b2c3d4',
      projectKey: 'proj-fixture',
      kind: 'run',
      title: 'build the thing',
      status: 'completed',
      createdAt: TS,
      updatedAt: TS2,
      lastSeq: 5,
    },
    corruptLines: 0,
    tornTail: false,
    records: [
      { schema: 1, seq: 1, ts: TS, type: 'message', data: { role: 'user', content: 'please build it' } },
      {
        schema: 1,
        seq: 2,
        ts: TS,
        type: 'usage',
        data: {
          promptTokens: 10,
          completionTokens: 5,
          totalTokens: 15,
          costUsd: 0.001,
          estimated: false,
          iteration: 0,
        },
      },
      {
        schema: 1,
        seq: 3,
        ts: TS,
        type: 'checkpoint',
        data: {
          goal: 'build the thing',
          iteration: 1,
          snapshot: {
            artifacts: [{ path: 'out.txt', bytes: 3, dryRun: false }],
            checks: [{ tool: 'write_file', label: 'file write', success: true, detail: 'wrote out.txt' }],
            errors: [],
            toolCount: 1,
          },
        },
      },
      {
        schema: 1,
        seq: 4,
        ts: TS,
        type: 'compaction',
        data: { summary: 'earlier work summarized', droppedMessages: 2 },
      },
      { schema: 1, seq: 5, ts: TS, type: 'message', data: { role: 'assistant', content: 'done: created out.txt' } },
    ],
  };
}

const GOLDEN_MD = `# CodeThon session transcript

- Session: 2026-01-01T00-00-00-000Z-a1b2c3d4
- Kind: run
- Status: completed
- Created: 2026-01-01T00:00:00.000Z
- Updated: 2026-01-01T00:01:05.000Z
- Duration: 1m 5s
- Records: 5
- Goal: build the thing

## Usage

- Prompt tokens: 10
- Completion tokens: 5
- Total tokens: 15
- Cost (USD): $0.0010

## Artifacts

- out.txt (3 bytes)

## Checks

- pass: file write — wrote out.txt

## Timeline

- [seq 1 · 2026-01-01T00:00:00.000Z] message — **user**
  please build it
- [seq 2 · 2026-01-01T00:00:00.000Z] usage — +10 prompt / +5 completion tokens (iteration 0)
- [seq 3 · 2026-01-01T00:00:00.000Z] checkpoint — iteration 1; 1 artifact(s), 1 check(s); goal: build the thing
- [seq 4 · 2026-01-01T00:00:00.000Z] compaction — dropped 2 message(s); earlier work summarized
- [seq 5 · 2026-01-01T00:00:00.000Z] message — **assistant**
  done: created out.txt
`;

describe('transcript exporter golden formats (#107)', () => {
  it('markdown matches the golden fixture exactly', () => {
    const md = formatTranscriptMarkdown(buildTranscript(fixture()));
    expect(md).toBe(GOLDEN_MD);
  });

  it('json is {meta, records} as stored plus derived summaries', () => {
    const parsed = JSON.parse(formatTranscriptJson(buildTranscript(fixture())));
    expect(parsed.meta.sessionId).toBe('2026-01-01T00-00-00-000Z-a1b2c3d4');
    expect(parsed.records).toHaveLength(5);
    expect(parsed.records[0].data.content).toBe('please build it');
    expect(parsed.usage).toEqual({
      promptTokens: 10,
      completionTokens: 5,
      totalTokens: 15,
      costUsd: 0.001,
      estimated: false,
    });
    expect(parsed.artifacts).toEqual([{ path: 'out.txt', bytes: 3, dryRun: false }]);
    expect(parsed.checks[0].detail).toBe('wrote out.txt');
    expect(parsed.goal).toBe('build the thing');
    expect(parsed.durationMs).toBe(65_000);
    expect(parsed.corruptLines).toBe(0);
  });

  it('corrupt-line quarantine is recorded in the markdown header', () => {
    const loaded = { ...fixture(), corruptLines: 2, tornTail: true };
    const md = formatTranscriptMarkdown(buildTranscript(loaded));
    expect(md).toContain('2 unreadable line(s) were quarantined');
    expect(md).toContain('torn tail');
    // Readable records still export.
    expect(md).toContain('please build it');
  });
});

describe('sessions export command (#107)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
    }
  });

  function seedStore() {
    // Default (cwd-project) store: sessionsExportCommand resolves the
    // same default store the CLI uses.
    const store = new SessionStore();
    const meta = store.createSession({ kind: 'run', title: 'export me' });
    store.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'hello export' });
    store.appendRecord(meta.sessionId, 'usage', {
      promptTokens: 3,
      completionTokens: 2,
      totalTokens: 5,
      costUsd: 0.0001,
      estimated: false,
      iteration: 0,
    });
    return { store, meta };
  }

  it('--out writes atomically to the user-chosen path (never into the project tree by default)', async () => {
    const { meta } = seedStore();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-export-out-'));
    tempDirs.push(dir);
    const out = path.join(dir, 'transcript.md');

    const result = await sessionsExportCommand(meta.sessionId, { format: 'md', out });
    expect(result.success).toBe(true);
    expect(result.data?.out).toBe(out);
    const content = fs.readFileSync(out, 'utf-8');
    expect(content).toContain('hello export');
    expect(content).toContain('Total tokens: 5');
    // Atomic write leaves no temp siblings behind.
    expect(fs.readdirSync(dir)).toEqual(['transcript.md']);
  });

  it('stdout export emits parseable JSON records', async () => {
    const { meta } = seedStore();
    const chunks: string[] = [];
    const original = process.stdout.write.bind(process.stdout);
    (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
      chunks.push(String(chunk));
      const cb = rest.find((a: any) => typeof a === 'function');
      if (cb) cb();
      return true;
    };
    try {
      const result = await sessionsExportCommand(meta.sessionId, { format: 'json' });
      expect(result.success).toBe(true);
    } finally {
      (process.stdout as any).write = original;
    }
    const parsed = JSON.parse(chunks.join(''));
    expect(parsed.meta.sessionId).toBe(meta.sessionId);
    expect(parsed.records.map((r: any) => r.type)).toEqual(['message', 'usage']);
  });

  it('rejects invalid format and unknown session', async () => {
    const { meta } = seedStore();
    expect((await sessionsExportCommand(meta.sessionId, { format: 'yaml' })).success).toBe(false);
    expect((await sessionsExportCommand('no-such-session')).success).toBe(false);
    expect((await sessionsExportCommand()).success).toBe(false);
  });

  it('corrupt store lines export the readable prefix with the quarantine note', async () => {
    const { store, meta } = seedStore();
    const eventsPath = path.join(store.projectDir, `${meta.sessionId}.events.jsonl`);
    fs.appendFileSync(eventsPath, 'this is not json{\n');
    // A valid record after the corrupt line still exports.
    store.appendRecord(meta.sessionId, 'message', { role: 'assistant', content: 'after corrupt' });

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-export-corrupt-'));
    tempDirs.push(dir);
    const out = path.join(dir, 't.md');
    const result = await sessionsExportCommand(meta.sessionId, { format: 'md', out });
    expect(result.success).toBe(true);
    const content = fs.readFileSync(out, 'utf-8');
    expect(content).toContain('1 unreadable line(s) were quarantined');
    expect(content).toContain('hello export');
    expect(content).toContain('after corrupt');
  });

  it('REPL variadic form routes export without a separate handler entry', async () => {
    const { meta } = seedStore();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-export-repl-'));
    tempDirs.push(dir);
    const out = path.join(dir, 'r.md');
    const result = await sessionsCommand('export', meta.sessionId, '--format=md', '--out', out);
    expect(result.success).toBe(true);
    expect(fs.readFileSync(out, 'utf-8')).toContain('hello export');
  });

  it('parseExportArgs handles --flag value and --flag=value forms', () => {
    expect(parseExportArgs(['abc', '--format', 'json'])).toEqual({ sessionId: 'abc', format: 'json', out: undefined });
    expect(parseExportArgs(['--out=f.md', 'xyz'])).toEqual({ sessionId: 'xyz', format: 'md', out: 'f.md' });
  });
});

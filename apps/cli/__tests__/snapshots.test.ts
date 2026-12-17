import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = {
  content?: string;
  usage?: Usage;
  toolCall?: { id: string; tool: string; args: Record<string, unknown> };
};

const mockState = vi.hoisted(() => ({
  turns: [] as Turn[],
  captured: [] as string[][],
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'mock',
    supportsTools: true,
    getCost: () => 0,
    streamEvents: async function* (req: { messages: Array<{ content: string }> }) {
      mockState.captured.push(req.messages.map((m) => m.content));
      const turn = mockState.turns.shift() ?? { content: 'DONE: fallback' };
      if (turn.toolCall) {
        yield {
          type: 'tool-call',
          toolCallId: turn.toolCall.id,
          toolName: turn.toolCall.tool,
          input: turn.toolCall.args,
        };
      }
      if (turn.content) yield { type: 'text', text: turn.content };
      yield { type: 'finish', finishReason: 'stop', usage: turn.usage };
    },
    generate: async () => ({ content: 'unused' }),
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { JobLoop, type CheckpointState } from '../src/cil/job-loop';
import {
  GitShadowSnapshots,
  performRedo,
  performUndo,
  resolveSnapshotConfig,
} from '../src/sessions/git-shadow-snapshots';
import { SessionStore } from '../src/sessions/session-store';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const tempDirs: string[] = [];
let testDir = '';
let homeDir = '';

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-snapshots-proj-'));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-snapshots-home-'));
  tempDirs.push(testDir, homeDir);
});

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function write(rel: string, content: string): void {
  const abs = path.join(testDir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
}

function read(rel: string): string {
  return fs.readFileSync(path.join(testDir, rel), 'utf-8');
}

describe('GitShadowSnapshots (#162)', () => {
  it('baseline then attributed snapshots; ignore files respected; unchanged detected', async () => {
    write('a.txt', 'one');
    write('sub/b.txt', 'bee');
    write('.gitignore', 'ignored.log\n');
    write('ignored.log', 'secret-ish');
    const shadow = new GitShadowSnapshots({ projectRoot: testDir, homeDir, warn: () => undefined });

    const baseline = await shadow.snapshot();
    expect(baseline).toBeDefined();
    expect(baseline!.previousTree).toBeNull();
    expect(baseline!.changedPaths).toEqual([]);

    write('a.txt', 'two');
    const second = await shadow.snapshot();
    expect(second!.changedPaths).toEqual(['a.txt']);
    expect(second!.previousTree).toBe(baseline!.tree);

    write('ignored.log', 'changed but ignored');
    const third = await shadow.snapshot();
    expect(third!.unchanged).toBe(true);
    expect(third!.changedPaths).toEqual([]);
  }, 60_000);

  it('oversize files are excluded pre-add and reported', async () => {
    write('small.txt', 'small');
    const shadow = new GitShadowSnapshots({
      projectRoot: testDir,
      homeDir,
      maxFileBytes: 64 * 1024,
      warn: () => undefined,
    });
    await shadow.snapshot();
    write('big.bin', Buffer.alloc(200 * 1024, 3).toString('latin1'));
    const result = await shadow.snapshot();
    expect(result!.skippedOversize).toContain('big.bin');
    expect(result!.changedPaths).not.toContain('big.bin');
  }, 60_000);

  it('restoreTreeForPaths rewrites blobs and removes absent paths', async () => {
    write('a.txt', 'one');
    const shadow = new GitShadowSnapshots({ projectRoot: testDir, homeDir, warn: () => undefined });
    const baseline = await shadow.snapshot();
    write('a.txt', 'two');
    write('c.txt', 'see');
    const second = await shadow.snapshot();
    expect(second!.changedPaths).toEqual(expect.arrayContaining(['a.txt', 'c.txt']));

    const undone = await shadow.restoreTreeForPaths(baseline!.tree, second!.changedPaths);
    expect(read('a.txt')).toBe('one');
    expect(fs.existsSync(path.join(testDir, 'c.txt'))).toBe(false);
    expect(undone.restored).toContain('a.txt');
    expect(undone.removed).toContain('c.txt');

    const none = await shadow.restoreTreeForPaths(null, ['a.txt']);
    expect(none.removed).toEqual(['a.txt']);
    expect(fs.existsSync(path.join(testDir, 'a.txt'))).toBe(false);
  }, 60_000);

  it('resolveSnapshotConfig validates ranges and honours opt-out', () => {
    const warns: string[] = [];
    expect(resolveSnapshotConfig({}, () => undefined)).toEqual({
      enabled: true,
      maxFileBytes: 2 * 1024 * 1024,
      retentionDays: 7,
    });
    expect(resolveSnapshotConfig({ snapshots: { enabled: false } }, () => undefined).enabled).toBe(false);
    const bad = resolveSnapshotConfig({ snapshots: { maxFileBytes: 10, retentionDays: 0 } }, (m) => warns.push(m));
    expect(bad.maxFileBytes).toBe(2 * 1024 * 1024);
    expect(bad.retentionDays).toBe(7);
    expect(warns.length).toBe(2);
  });
});

describe('performUndo/performRedo over session records (#162)', () => {
  async function setupStoreWithAttribution() {
    write('a.txt', 'one');
    const store = new SessionStore(`proj-snap-${Math.random().toString(36).slice(2)}`);
    const { sessionId } = store.createSession({ kind: 'run', title: 'snap test' });
    const shadow = new GitShadowSnapshots({ projectRoot: testDir, homeDir, warn: () => undefined });
    const appendCheckpoint = (iteration: number, shadowData?: unknown) =>
      store.appendRecord(sessionId, 'checkpoint', {
        source: 'jobloop',
        iteration,
        goal: 'test',
        conversation: [{ role: 'user', content: `turn-${iteration}` }],
        projectContext: '',
        startTime: 0,
        timestamp: Date.now(),
        snapshot: { artifacts: [], checks: [], errors: [], toolCount: 0 },
        ...(shadowData ? { shadow: shadowData } : {}),
      });

    const baseline = await shadow.snapshot();
    appendCheckpoint(0, {
      iteration: 0,
      tree: baseline!.tree,
      commit: baseline!.commit,
      previousTree: null,
      changedPaths: [],
    });

    write('a.txt', 'two');
    const snap1 = await shadow.snapshot();
    appendCheckpoint(1, { ...snap1, iteration: 1 });

    write('c.txt', 'see');
    const snap2 = await shadow.snapshot();
    appendCheckpoint(2, { ...snap2, iteration: 2 });

    write('a.txt', 'three');
    const snap3 = await shadow.snapshot();
    appendCheckpoint(3, { ...snap3, iteration: 3 });
    return { store, sessionId };
  }

  it('undo walks attributed iterations backwards; redo replays them', async () => {
    const { store, sessionId } = await setupStoreWithAttribution();

    const undo1 = await performUndo(store, testDir, { homeDir });
    expect(undo1.ok).toBe(true);
    expect(undo1.iteration).toBe(3);
    expect(read('a.txt')).toBe('two');

    // Checkpoint rewound: latest checkpoint record is iteration 2's copy.
    const loaded1 = store.loadSession(sessionId)!;
    const checkpoints1 = loaded1.records.filter((r) => r.type === 'checkpoint');
    expect(checkpoints1[checkpoints1.length - 1].data.iteration).toBe(2);

    const undo2 = await performUndo(store, testDir, { homeDir });
    expect(undo2.iteration).toBe(2);
    expect(fs.existsSync(path.join(testDir, 'c.txt'))).toBe(false);
    expect(read('a.txt')).toBe('two');

    const redo1 = await performRedo(store, testDir, { homeDir });
    expect(redo1.ok).toBe(true);
    expect(redo1.iteration).toBe(2);
    expect(read('c.txt')).toBe('see');

    const redo2 = await performRedo(store, testDir, { homeDir });
    expect(redo2.iteration).toBe(3);
    expect(read('a.txt')).toBe('three');

    const redo3 = await performRedo(store, testDir, { homeDir });
    expect(redo3.ok).toBe(false);
    expect(redo3.message).toContain('Nothing to redo');
  }, 120_000);

  it('dryRun reports the target without applying or recording', async () => {
    const { store, sessionId } = await setupStoreWithAttribution();
    const before = store.loadSession(sessionId)!.records.length;
    const preview = await performUndo(store, testDir, { homeDir, dryRun: true });
    expect(preview.ok).toBe(true);
    expect(preview.message).toContain('[DRY RUN]');
    expect(read('a.txt')).toBe('three');
    expect(store.loadSession(sessionId)!.records.length).toBe(before);
  }, 120_000);

  it('nothing attributed -> structured nothing-to-undo', async () => {
    const store = new SessionStore(`proj-snap-empty-${Math.random().toString(36).slice(2)}`);
    store.createSession({ kind: 'run' });
    const outcome = await performUndo(store, testDir, { homeDir });
    expect(outcome.ok).toBe(false);
    expect(outcome.message).toContain('Nothing to undo');
  });
});

describe('JobLoop snapshot attribution (#162)', () => {
  const writeTurn = (id: string): Turn => ({
    toolCall: { id, tool: 'write_file', args: { path: 'out.txt', content: 'hi' } },
    usage: U,
  });
  const verifyTurn = (id: string): Turn => ({
    toolCall: { id, tool: 'run_command', args: { command: 'node --version' } },
    usage: U,
  });

  it('checkpoints carry shadow attribution; undo/redo replay through the store', async () => {
    const store = new SessionStore(`proj-snap-loop-${Math.random().toString(36).slice(2)}`);
    const { sessionId } = store.createSession({ kind: 'run', title: 'loop snap' });
    const checkpoints: CheckpointState[] = [];
    mockState.turns = [writeTurn('1'), verifyTurn('2')];
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      {
        snapshotHomeDir: homeDir,
        snapshots: true,
        onCheckpoint: (state) => {
          checkpoints.push(state);
          store.appendRecord(sessionId, 'checkpoint', { source: 'jobloop', ...state });
        },
      },
    );
    const result = await loop.execute('build the thing and create out.txt');
    expect(result.success).toBe(true);
    expect(fs.existsSync(path.join(testDir, 'out.txt'))).toBe(true);

    const attributed = checkpoints.filter((c) => c.shadow && c.shadow.changedPaths.includes('out.txt'));
    expect(attributed.length).toBeGreaterThanOrEqual(1);

    // CODETHON_HOME for perform* must match the loop's snapshot home.
    const undo = await performUndo(store, testDir, { homeDir });
    expect(undo.ok).toBe(true);
    expect(fs.existsSync(path.join(testDir, 'out.txt'))).toBe(false);

    const redo = await performRedo(store, testDir, { homeDir });
    expect(redo.ok).toBe(true);
    expect(read('out.txt')).toBe('hi');
  }, 120_000);

  it('layered snapshots.enabled=false turns attribution off', async () => {
    fs.mkdirSync(path.join(testDir, '.codethon'), { recursive: true });
    fs.writeFileSync(path.join(testDir, '.codethon', 'codethon.jsonc'), '{ "snapshots": { "enabled": false } }');
    const checkpoints: CheckpointState[] = [];
    mockState.turns = [writeTurn('1'), verifyTurn('2')];
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      {
        snapshotHomeDir: homeDir,
        snapshots: true,
        onCheckpoint: (state) => checkpoints.push(state),
      },
    );
    const result = await loop.execute('build the thing and create out.txt');
    expect(result.success).toBe(true);
    expect(checkpoints.some((c) => c.shadow)).toBe(false);
  }, 120_000);
});

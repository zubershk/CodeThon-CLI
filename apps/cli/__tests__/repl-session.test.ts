import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  provider: 'ollama' as string,
  model: 'llama3.2' as string,
  responses: [] as string[],
  captured: [] as Array<Array<{ role: string; content: string }>>,
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: mockState.provider,
      apiKey: 'test-key',
      model: mockState.model,
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

function mockProvider() {
  return {
    name: 'mock',
    supportsTools: false,
    getCost: () => 0,
    countTokens: (t: string) => Math.ceil(t.length / 4),
    generate: async (req: { messages: Array<{ role: string; content: string }> }) => {
      mockState.captured.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
      return { content: mockState.responses.shift() ?? 'mock answer' };
    },
  };
}

vi.mock('../src/llm/index', () => ({
  createProvider: () => mockProvider(),
  LLMRouter: class {},
  CostTracker: class {},
}));

vi.mock('@codethon/llm-client', () => ({
  createProvider: () => mockProvider(),
}));

vi.mock('../src/utils/web-search', () => ({
  searchWeb: async () => [],
  crawlUrl: async () => ({ text: '', url: '', title: '', links: [] }),
}));

import {
  compactReplHistoryIfNeeded,
  openReplSession,
  parseForkSpec,
  recordReplTurn,
  type OpenReplSession,
} from '../src/commands/repl';
import { naturalLanguageCommand } from '../src/commands/nl';
import { sessionsCommand } from '../src/commands/sessions';
import { SessionStore } from '../src/sessions/session-store';

const suiteHome = process.env.CODETHON_HOME;
const suiteCwd = process.cwd();
const tempDirs: string[] = [];

function makeHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-repl-home-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  return home;
}

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRepo(prefix = 'codethon-repl-repo-'): string {
  const dir = makeDir(prefix);
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

beforeEach(() => {
  mockState.provider = 'ollama';
  mockState.model = 'llama3.2';
  mockState.responses = [];
  mockState.captured = [];
});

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

describe('parseForkSpec (#77)', () => {
  it('parses plain and @seq specs, leaving malformed specs whole', () => {
    expect(parseForkSpec('abc-123')).toEqual({ sessionId: 'abc-123' });
    expect(parseForkSpec('abc-123@7')).toEqual({ sessionId: 'abc-123', uptoSeq: 7 });
    expect(parseForkSpec('abc@x')).toEqual({ sessionId: 'abc@x' });
    expect(parseForkSpec('@7')).toEqual({ sessionId: '@7' });
  });
});

describe('openReplSession / recordReplTurn (#77)', () => {
  it('lazily creates a titled repl session on first turn and persists the exchange', () => {
    makeHome();
    const store = new SessionStore('proj-repl-open');
    const state = openReplSession({}, store);
    expect(state.sessionId).toBeNull();
    expect(state.history).toEqual([]);

    recordReplTurn(state, 'hello repl world', 'hi there');

    expect(state.sessionId).toBeTruthy();
    const meta = store.loadSession(state.sessionId!)!.meta;
    expect(meta.kind).toBe('repl');
    expect(meta.title).toBe('hello repl world');
    expect(state.history).toEqual([
      { role: 'user', content: 'hello repl world' },
      { role: 'assistant', content: 'hi there' },
    ]);
    const loaded = store.loadSession(state.sessionId!)!;
    expect(loaded.records.map((r) => r.type)).toEqual(['message', 'message']);
  });

  it('resumes a session by id, reopens its status, and loads its history', () => {
    makeHome();
    const store = new SessionStore('proj-repl-resume');
    const seed = openReplSession({}, store);
    recordReplTurn(seed, 'first question', 'first answer');
    recordReplTurn(seed, 'second question', 'second answer');
    const id = seed.sessionId!;
    store.updateMeta(id, { status: 'completed' });

    const reopened = openReplSession({ resumeId: id }, store);
    expect(reopened.sessionId).toBe(id);
    expect(reopened.created).toBe(false);
    expect(reopened.history.map((m) => m.content)).toEqual([
      'first question',
      'first answer',
      'second question',
      'second answer',
    ]);
    expect(store.loadSession(id)!.meta.status).toBe('open');
  });

  it('continue picks the most recently updated repl session (ignoring other kinds)', async () => {
    makeHome();
    const store = new SessionStore('proj-repl-continue');
    const s1 = openReplSession({}, store);
    recordReplTurn(s1, 'older session', 'a1');
    const s2 = openReplSession({}, store);
    recordReplTurn(s2, 'newer session', 'a2');
    // Bump s1 most-recently-updated, then add an even newer non-repl session.
    // Sleep first: updatedAt is ms-resolution and fast CI hosts can do all
    // of the above inside a single millisecond (observed flake on main).
    await new Promise((r) => setTimeout(r, 15));
    store.appendRecord(s1.sessionId!, 'message', { role: 'user', content: 'bump' });
    const run = store.createSession({ kind: 'run', title: 'a run session' });

    const continued = openReplSession({ continue: true }, store);
    expect(continued.sessionId).toBe(s1.sessionId);
    expect(continued.sessionId).not.toBe(run.sessionId);
    expect(continued.history[0].content).toBe('older session');
  });

  it('throws for unknown resume/fork ids', () => {
    makeHome();
    const store = new SessionStore('proj-repl-missing');
    expect(() => openReplSession({ resumeId: 'no-such-id' }, store)).toThrow(/not found/);
    expect(() => openReplSession({ forkId: 'no-such-id' }, store)).toThrow(/not found/);
  });

  it('forks at a message boundary and opens the fork', () => {
    makeHome();
    const store = new SessionStore('proj-repl-fork');
    const seed = openReplSession({}, store);
    recordReplTurn(seed, 'q1', 'a1');
    recordReplTurn(seed, 'q2', 'a2');

    const forked = openReplSession({ forkId: seed.sessionId!, forkAtSeq: 2 }, store);
    expect(forked.forkedFrom).toBe(seed.sessionId);
    expect(forked.created).toBe(true);
    expect(forked.sessionId).not.toBe(seed.sessionId);
    expect(forked.history.map((m) => m.content)).toEqual(['q1', 'a1']);
    // Source untouched.
    expect(store.loadSession(seed.sessionId!)!.records).toHaveLength(4);
  });
});

describe('compactReplHistoryIfNeeded (#77)', () => {
  it('compacts over-window history, persists the event, and leaves small history alone', async () => {
    makeHome();
    const store = new SessionStore('proj-repl-compact');
    const meta = store.createSession({ kind: 'repl', title: 'big history' });
    const fillers = Array.from({ length: 8 }, (_, i) => ({
      role: (i % 2 === 0 ? 'assistant' : 'user') as 'assistant' | 'user',
      content: `filler ${i}`,
    }));
    const state: OpenReplSession = {
      store,
      sessionId: meta.sessionId,
      history: [{ role: 'user', content: 'say hello' }, { role: 'user', content: 'x'.repeat(30000) }, ...fillers],
      created: false,
    };

    expect(await compactReplHistoryIfNeeded(state)).toBe(true);
    expect(state.history).toHaveLength(9);
    expect(state.history[0].content.startsWith('[Context compacted')).toBe(true);
    expect(state.history.map((m) => m.content).join('\n')).not.toContain('x'.repeat(1000));

    const loaded = store.loadSession(meta.sessionId)!;
    const compactions = loaded.records.filter((r) => r.type === 'compaction');
    expect(compactions).toHaveLength(1);
    expect(compactions[0].data.goal).toContain('say hello');

    const small: OpenReplSession = {
      store,
      sessionId: meta.sessionId,
      history: [{ role: 'user', content: 'hi' }],
      created: false,
    };
    expect(await compactReplHistoryIfNeeded(small)).toBe(false);
    expect(small.history).toEqual([{ role: 'user', content: 'hi' }]);
  });
});

describe('nl history threading (#77)', () => {
  it('places prior turns between system and the new query', async () => {
    makeHome();
    const repo = makeRepo();
    mockState.responses = ['the answer'];
    process.chdir(repo);
    let result: Awaited<ReturnType<typeof naturalLanguageCommand>>;
    try {
      result = await naturalLanguageCommand('next question', {
        history: [
          { role: 'user', content: 'first q' },
          { role: 'assistant', content: 'first a' },
        ],
      });
    } finally {
      process.chdir(suiteCwd);
    }

    expect(result.success).toBe(true);
    expect(mockState.captured).toHaveLength(1);
    const messages = mockState.captured[0];
    expect(messages[0].role).toBe('system');
    expect(messages.slice(1)).toEqual([
      { role: 'user', content: 'first q' },
      { role: 'assistant', content: 'first a' },
      { role: 'user', content: 'next question' },
    ]);
  });
});

describe('sessionsCommand (#77)', () => {
  it('lists the current project sessions from the store', async () => {
    makeHome();
    const repo = makeRepo();
    process.chdir(repo);
    let result: Awaited<ReturnType<typeof sessionsCommand>>;
    try {
      const store = new SessionStore(); // canonical key from cwd (repo)
      const meta = store.createSession({ kind: 'repl', title: 'listing test' });
      store.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'q' });
      result = await sessionsCommand();
      expect(result.success).toBe(true);
      const sessions = result.data?.sessions as Array<{ sessionId: string }>;
      expect(sessions).toHaveLength(1);
      expect(sessions[0].sessionId).toBe(meta.sessionId);
    } finally {
      process.chdir(suiteCwd);
    }
    expect(result!.success).toBe(true);
  });

  it('resume marks an existing session open without launching a nested REPL', async () => {
    makeHome();
    const repo = makeRepo();
    process.chdir(repo);
    try {
      const store = new SessionStore();
      const meta = store.createSession({ kind: 'repl', title: 'resume me', status: 'completed' });
      store.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'hello' });

      const result = await sessionsCommand('resume', meta.sessionId);

      expect(result.success).toBe(true);
      expect(store.loadSession(meta.sessionId)!.meta.status).toBe('open');
    } finally {
      process.chdir(suiteCwd);
    }
  });

  it('fork copies records up to the requested sequence', async () => {
    makeHome();
    const repo = makeRepo();
    process.chdir(repo);
    try {
      const store = new SessionStore();
      const meta = store.createSession({ kind: 'repl', title: 'fork me' });
      store.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'one' });
      store.appendRecord(meta.sessionId, 'message', { role: 'assistant', content: 'two' });
      store.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'three' });

      const result = await sessionsCommand('fork', `${meta.sessionId}@2`);

      expect(result.success).toBe(true);
      const forkId = result.data?.sessionId as string;
      expect(forkId).toBeTruthy();
      expect(forkId).not.toBe(meta.sessionId);
      const forked = store.loadSession(forkId)!;
      expect(forked.records.map((r) => r.data.content)).toEqual(['one', 'two']);
      expect(store.loadSession(meta.sessionId)!.records).toHaveLength(3);
    } finally {
      process.chdir(suiteCwd);
    }
  });

  it('unknown subcommands fail instead of silently listing sessions', async () => {
    makeHome();
    const repo = makeRepo();
    process.chdir(repo);
    try {
      const result = await sessionsCommand('frobnicate');
      expect(result.success).toBe(false);
      expect(result.message).toContain('Unknown sessions subcommand');
    } finally {
      process.chdir(suiteCwd);
    }
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  generateCalls: 0,
  generateResponse: '"Fix the login redirect loop"',
  generateError: null as Error | null,
  validateOk: true,
  lastRequest: null as any,
}));

vi.mock('../src/utils/config', async (importOriginal: any) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () =>
      mockState.validateOk ? { ok: true as const } : { ok: false as const, message: 'no key' },
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'mock',
    supportsTools: true,
    getCost: () => 0,
    generate: async (req: any) => {
      mockState.generateCalls++;
      mockState.lastRequest = req;
      if (mockState.generateError) throw mockState.generateError;
      return { content: mockState.generateResponse };
    },
    streamEvents: async function* () {
      yield { type: 'finish', finishReason: 'stop' };
    },
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { maybeGenerateSessionTitle } from '../src/sessions/auto-title';
import { SessionStore } from '../src/sessions/session-store';

const tempDirs: string[] = [];
let store: SessionStore;

beforeEach(() => {
  mockState.generateCalls = 0;
  mockState.generateResponse = '"Fix the login redirect loop"';
  mockState.generateError = null;
  mockState.validateOk = true;
  mockState.lastRequest = null;
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-autotitle-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  store = new SessionStore('proj-autotitle');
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

function seedSession(title?: string): string {
  const meta = store.createSession({ kind: 'repl', title });
  store.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'login keeps redirecting to /login' });
  store.appendRecord(meta.sessionId, 'message', { role: 'assistant', content: 'The session cookie path is wrong.' });
  return meta.sessionId;
}

describe('maybeGenerateSessionTitle (#148)', () => {
  it('generates, sanitizes quotes, and persists the title', async () => {
    const id = seedSession();
    expect(await maybeGenerateSessionTitle(store, id)).toBe(true);
    expect(store.loadSession(id)?.meta.title).toBe('Fix the login redirect loop');
    expect(mockState.generateCalls).toBe(1);
    expect(mockState.lastRequest.maxTokens).toBe(32);
    expect(mockState.lastRequest.messages[0].content).toContain('login keeps redirecting');
  });

  it('no-ops when a title exists and force is not set; second call does not re-generate', async () => {
    const id = seedSession('existing title');
    expect(await maybeGenerateSessionTitle(store, id)).toBe(false);
    expect(mockState.generateCalls).toBe(0);

    const id2 = seedSession();
    expect(await maybeGenerateSessionTitle(store, id2)).toBe(true);
    expect(await maybeGenerateSessionTitle(store, id2)).toBe(false);
    expect(mockState.generateCalls).toBe(1);
  });

  it('forceTitleIfEquals only overwrites the placeholder', async () => {
    const placeholder = seedSession('myrepo');
    expect(await maybeGenerateSessionTitle(store, placeholder, { forceTitleIfEquals: 'myrepo' })).toBe(true);
    expect(store.loadSession(placeholder)?.meta.title).toBe('Fix the login redirect loop');

    const real = seedSession('Real Title');
    expect(await maybeGenerateSessionTitle(store, real, { forceTitleIfEquals: 'myrepo' })).toBe(false);
    expect(store.loadSession(real)?.meta.title).toBe('Real Title');
  });

  it('force overwrites an existing (placeholder) title', async () => {
    const id = seedSession('login keeps redirecting to /login');
    expect(await maybeGenerateSessionTitle(store, id, { force: true })).toBe(true);
    expect(store.loadSession(id)?.meta.title).toBe('Fix the login redirect loop');
  });

  it('provider failure or empty response leaves the title untouched, never throws', async () => {
    const id = seedSession();
    mockState.generateError = new Error('provider down');
    expect(await maybeGenerateSessionTitle(store, id)).toBe(false);
    expect(store.loadSession(id)?.meta.title).toBeNull();

    mockState.generateError = null;
    mockState.generateResponse = '   \n  ';
    expect(await maybeGenerateSessionTitle(store, id)).toBe(false);
    expect(store.loadSession(id)?.meta.title).toBeNull();
  });

  it('skips silently when no provider is configured', async () => {
    const id = seedSession();
    mockState.validateOk = false;
    expect(await maybeGenerateSessionTitle(store, id)).toBe(false);
    expect(mockState.generateCalls).toBe(0);
  });

  it('requires a complete first exchange (user + assistant)', async () => {
    const meta = store.createSession({ kind: 'repl' });
    store.appendRecord(meta.sessionId, 'message', { role: 'user', content: 'only user so far' });
    expect(await maybeGenerateSessionTitle(store, meta.sessionId)).toBe(false);
    expect(mockState.generateCalls).toBe(0);
    expect(await maybeGenerateSessionTitle(store, 'no-such-session')).toBe(false);
  });

  it('injected generator is used without touching provider config checks', async () => {
    const id = seedSession();
    mockState.validateOk = false;
    const ok = await maybeGenerateSessionTitle(store, id, {
      generateTitle: async ({ userText }) => `About: ${userText.slice(0, 20)}`,
    });
    expect(ok).toBe(true);
    expect(store.loadSession(id)?.meta.title).toContain('About:');
    expect(mockState.generateCalls).toBe(0);
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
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
  capturedImages: [] as Array<Array<{ data?: string; url?: string; mediaType?: string } | null>>,
  modelIds: [] as string[],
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
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: (config: { modelId?: string }) => {
    mockState.modelIds.push(config?.modelId ?? '');
    return {
      name: 'mock',
      supportsTools: true,
      getCost: () => 0,
      streamEvents: async function* (req: { messages: Array<{ content: string }> }) {
        mockState.captured.push(req.messages.map((m) => m.content));
        mockState.capturedImages.push(
          req.messages.map((m) => ((m as { images?: unknown }).images as any)?.[0] ?? null),
        );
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
    };
  },
  LLMRouter: class {},
  CostTracker: class {},
}));

import { AcpServer } from '../src/acp/acp-server';
import { SessionStore } from '../src/sessions/session-store';
import { canonicalProjectKey } from '../src/utils/config';
import { ApprovalRuleStore } from '../src/utils/approval-rules';
import { catalogCachePath, resetCatalogStateForTest, writeCatalogCache } from '../src/llm/model-catalog';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const GOAL_TEXT = 'build the thing and create out.txt';

const tempDirs: string[] = [];
let cwd = '';

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  mockState.capturedImages = [];
  mockState.modelIds = [];
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-acp-'));
  tempDirs.push(cwd);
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

class TestClient {
  readonly input = new PassThrough();
  readonly output = new PassThrough();
  readonly messages: any[] = [];
  permissionRequests: any[] = [];
  autoOption: ((msg: any) => string | null) | null = () => 'once';
  private buffer = '';
  private serverPromise: Promise<void>;

  constructor() {
    const server = new AcpServer({ input: this.input, output: this.output, processCwd: cwd });
    this.serverPromise = server.run();
    this.output.setEncoding('utf-8');
    this.output.on('data', (chunk: string) => {
      this.buffer += chunk;
      let idx = this.buffer.indexOf('\n');
      while (idx >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (line) this.onLine(line);
        idx = this.buffer.indexOf('\n');
      }
    });
  }

  private onLine(line: string) {
    const msg = JSON.parse(line); // stdout purity: every line must be JSON-RPC
    expect(msg.jsonrpc).toBe('2.0');
    this.messages.push(msg);
    if (msg.method === 'session/request_permission' && msg.id !== undefined) {
      this.permissionRequests.push(msg);
      const optionId = this.autoOption?.(msg) ?? null;
      if (optionId !== null) {
        this.respond(msg.id, { outcome: { outcome: 'selected', optionId } });
      }
    }
  }

  send(obj: unknown): void {
    this.input.write(`${JSON.stringify(obj)}\n`);
  }

  respond(id: unknown, result: unknown): void {
    this.send({ jsonrpc: '2.0', id, result });
  }

  async request(id: number, method: string, params: Record<string, unknown>): Promise<any> {
    this.send({ jsonrpc: '2.0', id, method, params });
    return this.waitFor((m) => m.id === id, `response to ${method}`);
  }

  async waitFor(pred: (m: any) => boolean, label: string, timeoutMs = 20_000): Promise<any> {
    const start = Date.now();
    for (;;) {
      const found = this.messages.find(pred);
      if (found) return found;
      if (Date.now() - start > timeoutMs)
        throw new Error(`timed out waiting for ${label}; got ${this.messages.length} messages`);
      await new Promise((r) => setTimeout(r, 10));
    }
  }

  notificationsFrom(index: number): any[] {
    return this.messages.slice(index).filter((m) => typeof m.method === 'string');
  }

  async close(): Promise<void> {
    this.input.end();
    await Promise.race([this.serverPromise, new Promise((r) => setTimeout(r, 3000))]);
  }
}

async function newSession(client: TestClient): Promise<string> {
  const res = await client.request(100, 'session/new', { cwd });
  expect(res.error).toBeUndefined();
  return res.result.sessionId as string;
}

describe('ACP handshake + auth (#128)', () => {
  it('initialize advertises capabilities; authenticate gates methods', async () => {
    const client = new TestClient();
    try {
      const init = await client.request(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
      expect(init.result.protocolVersion).toBe(1);
      expect(init.result.agentCapabilities.loadSession).toBe(true);
      expect(init.result.authMethods[0].id).toBe('codethon-login');

      const auth = await client.request(2, 'authenticate', { methodId: 'codethon-login' });
      expect(auth.error).toBeUndefined();

      const bad = await client.request(3, 'authenticate', { methodId: 'nope' });
      expect(bad.error.code).toBe(-32000);

      const unknown = await client.request(4, 'bogus/method', {});
      expect(unknown.error.code).toBe(-32601);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('rejects relative cwd and unknown sessions', async () => {
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const rel = await client.request(2, 'session/new', { cwd: 'relative/path' });
      expect(rel.error.code).toBe(-32602);
      const missing = await client.request(3, 'session/prompt', {
        sessionId: 'no-such-session',
        prompt: [{ type: 'text', text: 'hi' }],
      });
      expect(missing.error.code).toBe(-32602);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe('ACP prompt flow with permissions (#128)', () => {
  it('prompt executes tools through client permissions and completes', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    ];
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const commands = await client.waitFor(
        (m) => m.method === 'session/update' && m.params?.update?.sessionUpdate === 'available_commands_update',
        'available_commands_update',
      );
      expect(commands.params.update.availableCommands.map((c: any) => c.name)).toContain('compact');

      const res = await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: GOAL_TEXT }],
      });
      expect(res.error).toBeUndefined();
      expect(res.result.stopReason).toBe('end_turn');
      expect(res.result.usage.totalTokens).toBeGreaterThan(0);

      expect(fs.readFileSync(path.join(cwd, 'out.txt'), 'utf-8')).toBe('hi');
      // Permission round-trips offered once/always/reject.
      expect(client.permissionRequests.length).toBeGreaterThanOrEqual(1);
      const first = client.permissionRequests[0];
      expect(first.params.options.map((o: any) => o.optionId)).toEqual(['once', 'always', 'reject']);
      expect(first.params.toolCall.toolCallId).toBeTruthy();
      // Structured diff payload rides the permission request (#161).
      const diffBlock = first.params.toolCall.content?.find((c: any) => c.type === 'diff');
      expect(diffBlock?.newText).toContain('hi');
      expect(diffBlock?.path).toContain('out.txt');

      const toolCalls = client.messages.filter((m) => m.params?.update?.sessionUpdate === 'tool_call');
      expect(toolCalls.length).toBeGreaterThanOrEqual(1);
      const updates = client.messages.filter((m) => m.params?.update?.sessionUpdate === 'tool_call_update');
      expect(updates.some((u) => u.params.update.status === 'completed')).toBe(true);
      const usageUpdates = client.messages.filter((m) => m.params?.update?.sessionUpdate === 'usage_update');
      expect(usageUpdates.length).toBeGreaterThanOrEqual(1);

      // Persisted into the session store.
      const store = new SessionStore(canonicalProjectKey(cwd));
      const loaded = store.loadSession(sessionId)!;
      expect(loaded.records.some((r) => r.type === 'message' && r.data.role === 'user')).toBe(true);
      expect(loaded.records.some((r) => r.type === 'usage')).toBe(true);
      expect(loaded.records.some((r) => r.type === 'checkpoint')).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('rejecting a permission denies the write; run continues to incomplete end', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
    ];
    const client = new TestClient();
    client.autoOption = () => 'reject';
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const res = await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: GOAL_TEXT }],
      });
      expect(res.error).toBeUndefined();
      expect(fs.existsSync(path.join(cwd, 'out.txt'))).toBe(false);
      const updates = client.messages.filter((m) => m.params?.update?.sessionUpdate === 'tool_call_update');
      expect(updates.some((u) => u.params.update.status === 'failed')).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('"always" persists a saved rule for the next identical request', async () => {
    const client = new TestClient();
    client.autoOption = (msg) => (msg.params.toolCall.title.includes('out.txt') ? 'always' : 'once');
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      mockState.turns = [
        { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
        { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
      ];
      const res = await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: GOAL_TEXT }],
      });
      expect(res.result.stopReason).toBe('end_turn');
      const store = new ApprovalRuleStore({ projectKey: canonicalProjectKey(cwd) });
      const rules = store.visibleRules();
      expect(rules.some((r) => r.tool === 'write_file' && r.decision === 'allow')).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe('ACP session lifecycle (#128)', () => {
  it('load replays, fork branches, resume attaches, list paginates, close+delete work', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    ];
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: GOAL_TEXT }],
      });

      // Load replays message chunks after the load point.
      const beforeLoad = client.messages.length;
      const loaded = await client.request(11, 'session/load', { sessionId, cwd });
      expect(loaded.error).toBeUndefined();
      const replayed = client.notificationsFrom(beforeLoad);
      expect(replayed.some((m) => m.params?.update?.sessionUpdate === 'user_message_chunk')).toBe(true);

      // Fork produces a distinct loadable session.
      const forked = await client.request(12, 'session/fork', { sessionId, cwd });
      expect(forked.error).toBeUndefined();
      expect(forked.result.sessionId).not.toBe(sessionId);
      const forkLoad = await client.request(13, 'session/load', { sessionId: forked.result.sessionId, cwd });
      expect(forkLoad.error).toBeUndefined();

      // List contains both.
      const list = await client.request(14, 'session/list', { cwd });
      const ids = (list.result.sessions as any[]).map((s) => s.sessionId);
      expect(ids).toContain(sessionId);
      expect(ids).toContain(forked.result.sessionId);

      const closed = await client.request(15, 'session/close', { sessionId: forked.result.sessionId });
      expect(closed.error).toBeUndefined();
      const deleted = await client.request(16, 'session/delete', { sessionId, cwd });
      expect(deleted.error).toBeUndefined();
      const store = new SessionStore(canonicalProjectKey(cwd));
      expect(store.loadSession(sessionId)).toBeNull();
    } finally {
      await client.close();
    }
  }, 60_000);

  it('set_config_option switches the model for later prompts', async () => {
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const bad = await client.request(5, 'session/set_config_option', {
        sessionId,
        configId: 'model',
        value: 'openai/nope-model',
      });
      expect(bad.error.code).toBe(-32602);

      const ok = await client.request(6, 'session/set_config_option', {
        sessionId,
        configId: 'model',
        value: 'ollama/llama3.2',
      });
      expect(ok.error).toBeUndefined();
      expect(ok.result.configOptions[0].currentValue).toBe('ollama/llama3.2');

      mockState.turns = [{ content: 'DONE: nothing to do' }];
      mockState.modelIds = [];
      await client.request(7, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'say hello' }],
      });
      expect(mockState.modelIds).toContain('llama3.2');
    } finally {
      await client.close();
    }
  }, 60_000);

  it('session/new lists synced catalog models in config options (#166)', async () => {
    const homeDir = process.env.CODETHON_HOME as string;
    const cacheFile = catalogCachePath(homeDir);
    const prior = fs.existsSync(cacheFile) ? fs.readFileSync(cacheFile, 'utf-8') : undefined;
    const client = new TestClient();
    try {
      writeCatalogCache(
        {
          version: 1,
          fetchedAt: new Date().toISOString(),
          sourceUrl: 'fixture',
          models: [
            { provider: 'openai', modelId: 'gpt-catalog-only', displayName: 'GPT Catalog Only' },
            { provider: 'openai', modelId: 'gpt-4o', displayName: 'GPT-4o (catalog name should lose)' },
          ],
        },
        homeDir,
      );
      resetCatalogStateForTest();
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const res = await client.request(42, 'session/new', { cwd });
      expect(res.error).toBeUndefined();
      const options = res.result.configOptions[0].options as Array<{ value: string; name: string }>;
      const catalogOnly = options.find((o) => o.value === 'openai/gpt-catalog-only');
      expect(catalogOnly?.name).toBe('GPT Catalog Only (catalog)');
      // Curated registry wins the gpt-4o conflict (single entry, registry name).
      const gpt4o = options.filter((o) => o.value === 'openai/gpt-4o');
      expect(gpt4o).toHaveLength(1);
      expect(gpt4o[0].name).toBe('GPT-4o');
    } finally {
      await client.close();
      if (prior === undefined) {
        try {
          fs.rmSync(cacheFile, { force: true });
        } catch {
          /* ignore */
        }
      } else {
        fs.writeFileSync(cacheFile, prior, 'utf-8');
      }
      resetCatalogStateForTest();
    }
  }, 60_000);

  it('/compact appends a compaction record and a truncated checkpoint', async () => {
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const store = new SessionStore(canonicalProjectKey(cwd));
      for (let i = 0; i < 10; i++) {
        store.appendRecord(sessionId, 'message', {
          role: i % 2 === 0 ? 'user' : 'assistant',
          content: `message ${i} ${'word '.repeat(20)}`,
        });
      }
      const res = await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: '/compact' }],
      });
      expect(res.result.stopReason).toBe('end_turn');
      const loaded = store.loadSession(sessionId)!;
      expect(loaded.records.some((r) => r.type === 'compaction')).toBe(true);
      const checkpoint = [...loaded.records].reverse().find((r) => r.type === 'checkpoint');
      const conversation = checkpoint?.data.conversation as any[] | undefined;
      expect(conversation).toBeDefined();
      expect(conversation!.length).toBeLessThanOrEqual(9);
      expect(conversation![0].role).toBe('assistant');
    } finally {
      await client.close();
    }
  }, 60_000);

  it('session/cancel stops a running prompt with stopReason cancelled', async () => {
    mockState.turns = [
      {
        toolCall: { id: '1', tool: 'run_command', args: { command: 'node -e "setTimeout(() => {}, 30000)"' } },
        usage: U,
      },
    ];
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const promptPromise = client.request(10, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'run a long sleep command' }],
      });
      await client.waitFor((m) => m.params?.update?.sessionUpdate === 'tool_call', 'tool_call notification');
      const started = Date.now();
      const cancelRes = await client.request(11, 'session/cancel', { sessionId });
      expect(cancelRes.error).toBeUndefined();
      const res = await promptPromise;
      expect(res.result.stopReason).toBe('cancelled');
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      await client.close();
    }
  }, 60_000);
});

describe('ACP image input (#168)', () => {
  const IMG = { type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' };

  function writeVerifyTurns(): void {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    ];
  }

  function capturedText(): string {
    return mockState.captured.map((c) => c.join('\n')).join('\n---\n');
  }

  function capturedImagesFlat(): Array<{ data?: string; url?: string; mediaType?: string } | null> {
    return mockState.capturedImages.flat();
  }

  it('initialize advertises image capability for the configured vision model', async () => {
    const client = new TestClient();
    try {
      const init = await client.request(1, 'initialize', { protocolVersion: 1 });
      expect(init.result.agentCapabilities.promptCapabilities.image).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('image prompt round-trips into generations, store record, and resumed checkpoint', async () => {
    writeVerifyTurns();
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const res = await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: GOAL_TEXT }, IMG],
      });
      expect(res.error).toBeUndefined();
      expect(res.result.stopReason).toBe('end_turn');
      expect(capturedImagesFlat().some((i) => i?.data === 'aGVsbG8=')).toBe(true);

      const store = new SessionStore(canonicalProjectKey(cwd));
      const loaded = store.loadSession(sessionId)!;
      const userRecord = loaded.records.find(
        (r) => r.type === 'message' && r.data.role === 'user' && Array.isArray(r.data.images),
      );
      expect((userRecord?.data.images as Array<{ data?: string }> | undefined)?.[0]?.data).toBe('aGVsbG8=');

      // Second prompt resumes from the checkpoint: the image part from
      // the first prompt must still be in the resumed conversation.
      const genCount = mockState.capturedImages.length;
      writeVerifyTurns();
      const res2 = await client.request(11, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: GOAL_TEXT }],
      });
      expect(res2.error).toBeUndefined();
      expect(
        mockState.capturedImages
          .slice(genCount)
          .flat()
          .some((i) => i?.data === 'aGVsbG8='),
      ).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('unsupported model degrades images to an explicit note and completes', async () => {
    writeVerifyTurns();
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const sw = await client.request(21, 'session/set_config_option', {
        sessionId,
        configId: 'model',
        value: 'groq/llama-3.3-70b-versatile',
      });
      expect(sw.error).toBeUndefined();
      const res = await client.request(22, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: GOAL_TEXT }, IMG],
      });
      expect(res.error).toBeUndefined();
      expect(res.result.stopReason).toBe('end_turn');
      expect(capturedText()).toContain('[image content omitted');
      expect(capturedText()).toContain('does not support image input');
      expect(capturedImagesFlat().every((i) => i === null)).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('oversized image is rejected with a clear error before any generation', async () => {
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const before = mockState.captured.length;
      const res = await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [
          { type: 'text', text: GOAL_TEXT },
          { type: 'image', mimeType: 'image/png', data: 'A'.repeat(7_000_000) },
        ],
      });
      expect(res.error.code).toBe(-32602);
      expect(res.error.message).toContain('per-image limit');
      expect(mockState.captured.length).toBe(before);
    } finally {
      await client.close();
    }
  }, 30_000);

  it('malformed image block degrades to a note and the prompt completes', async () => {
    writeVerifyTurns();
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const res = await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: GOAL_TEXT }, { type: 'image' }],
      });
      expect(res.error).toBeUndefined();
      expect(res.result.stopReason).toBe('end_turn');
      expect(capturedText()).toContain('malformed image block');
      expect(capturedImagesFlat().every((i) => i === null)).toBe(true);
    } finally {
      await client.close();
    }
  }, 60_000);

  it('more than the per-turn image cap is rejected', async () => {
    const client = new TestClient();
    try {
      await client.request(1, 'initialize', { protocolVersion: 1 });
      const sessionId = await newSession(client);
      const res = await client.request(10, 'session/prompt', {
        sessionId,
        prompt: [
          { type: 'text', text: GOAL_TEXT },
          ...Array.from({ length: 5 }, () => ({ type: 'image', mimeType: 'image/png', data: 'aGVsbG8=' })),
        ],
      });
      expect(res.error.code).toBe(-32602);
      expect(res.error.message).toContain('too many images');
    } finally {
      await client.close();
    }
  }, 30_000);
});

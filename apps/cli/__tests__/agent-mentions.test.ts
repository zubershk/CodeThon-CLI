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

import { parseAgentMention, type AgentPreset } from '../src/agents/agent-presets';
import { AcpServer } from '../src/acp/acp-server';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

const tempDirs: string[] = [];
let cwd = '';

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  mockState.modelIds = [];
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-mentions-'));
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

function preset(patch: Partial<AgentPreset>): AgentPreset {
  return { name: 'maker', description: '', hidden: false, systemPrompt: '', source: 'test', ...patch };
}

describe('parseAgentMention (#160)', () => {
  const presets = new Map<string, AgentPreset>([
    ['maker', preset({ name: 'maker' })],
    ['team/reviewer', preset({ name: 'team/reviewer' })],
    ['secret', preset({ name: 'secret', hidden: true })],
  ]);

  it('parses leading mention incl. nested preset names', () => {
    const hit = parseAgentMention('@maker build the thing', presets);
    expect(hit && 'preset' in hit && hit.preset.name).toBe('maker');
    if (hit && 'preset' in hit) expect(hit.rest).toBe('build the thing');
    const nested = parseAgentMention('@team/reviewer check this', presets);
    expect(nested && 'preset' in nested && nested.preset.name).toBe('team/reviewer');
  });

  it('unknown presets error with visible list (hidden omitted)', () => {
    const miss = parseAgentMention('@nope hi', presets);
    expect(miss && 'error' in miss).toBe(true);
    if (miss && 'error' in miss) {
      expect(miss.error).toContain('maker');
      expect(miss.error).not.toContain('secret');
    }
  });

  it('non-mentions and bare @ return null', () => {
    expect(parseAgentMention('plain prompt', presets)).toBeNull();
    expect(parseAgentMention('email me @maker', presets)).toBeNull();
    expect(parseAgentMention('@', presets)).toBeNull();
    expect(parseAgentMention('@maker', presets)).toMatchObject({ preset: { name: 'maker' }, rest: '' });
  });
});

describe('ACP @agent mention prompts (#160)', () => {
  it('preset context + model apply per prompt; unknown preset errors without running', async () => {
    const agentsDir = path.join(cwd, '.codethon', 'agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, 'maker.md'),
      ['---', 'description: Maker', 'model: ollama/llama3.2', '---', 'MAKER-MARKER system prompt.'].join('\n'),
      'utf-8',
    );
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    ];

    const input = new PassThrough();
    const output = new PassThrough();
    const server = new AcpServer({ input, output, processCwd: cwd });
    const runPromise = server.run();
    const messages: any[] = [];
    let buffer = '';
    output.setEncoding('utf-8');
    output.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line);
          messages.push(msg);
          if (msg.method === 'session/request_permission' && msg.id !== undefined) {
            input.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: 'once' } } })}\n`,
            );
          }
        }
        idx = buffer.indexOf('\n');
      }
    });
    const send = (obj: unknown) => input.write(`${JSON.stringify(obj)}\n`);
    const waitFor = async (pred: (m: any) => boolean, label: string, timeoutMs = 20_000): Promise<any> => {
      const start = Date.now();
      for (;;) {
        const found = messages.find(pred);
        if (found) return found;
        if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
      await waitFor((m) => m.id === 1, 'initialize');
      send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd } });
      const created = await waitFor((m) => m.id === 2, 'session/new');
      const sessionId = created.result.sessionId as string;

      // Unknown preset: visible error chunk, no model call.
      const before = mockState.captured.length;
      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: '@nope do a thing' }] },
      });
      const badRes = await waitFor((m) => m.id === 3, 'unknown preset response');
      expect(badRes.result.stopReason).toBe('end_turn');
      const errChunk = await waitFor(
        (m) => m.params?.update?.content?.text?.includes('Unknown agent preset'),
        'unknown preset error chunk',
      );
      expect(errChunk.params.update.content.text).toContain('maker');
      expect(mockState.captured.length).toBe(before);

      // Known preset: context + model applied.
      mockState.modelIds = [];
      send({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: '@maker build the thing and create out.txt' }] },
      });
      const okRes = await waitFor((m) => m.id === 4, 'mention prompt response');
      expect(okRes.result.stopReason).toBe('end_turn');
      const all = mockState.captured.map((c) => c.join('\n')).join('\n---\n');
      expect(all).toContain('MAKER-MARKER');
      expect(mockState.modelIds).toContain('llama3.2');
      expect(fs.readFileSync(path.join(cwd, 'out.txt'), 'utf-8')).toBe('hi');
    } finally {
      input.end();
      await Promise.race([runPromise, new Promise((r) => setTimeout(r, 3000))]);
    }
  }, 60_000);
});

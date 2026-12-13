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

import {
  discoverUserCommands,
  expandCommandTemplate,
  resolveUserCommandInvocation,
} from '../src/commands/markdown-commands';
import type { AgentPreset } from '../src/agents/agent-presets';
import { AcpServer } from '../src/acp/acp-server';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

const tempDirs: string[] = [];
let cwd = '';
let home = '';

function writeCommand(base: string, rel: string, content: string): void {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
}

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-cmds-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-cmds-home-'));
  tempDirs.push(cwd, home);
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

describe('discovery + expansion (#149)', () => {
  it('discovers project/global commands, nearest wins, malformed skipped', () => {
    writeCommand(path.join(home, 'commands'), 'globalthing.md', '---\ndescription: Global\n---\nglobal body');
    writeCommand(
      path.join(cwd, '.codethon', 'commands'),
      'greet.md',
      '---\ndescription: Greet someone\n---\nSay hello to $1.',
    );
    writeCommand(path.join(cwd, '.codethon', 'commands'), 'broken.md', '---\nunterminated');
    const sub = path.join(cwd, 'sub');
    writeCommand(path.join(sub, '.codethon', 'commands'), 'greet.md', '---\ndescription: Near greet\n---\nNear hi $1.');

    const warnings: string[] = [];
    const commands = discoverUserCommands({ cwd: sub, homeDir: home, warn: (m) => warnings.push(m) });
    expect(commands.get('globalthing')?.template).toBe('global body');
    expect(commands.get('greet')?.description).toBe('Near greet');
    expect(commands.has('broken')).toBe(false);
    expect(warnings.some((w) => w.includes('broken'))).toBe(true);
  });

  it('expands $ARGUMENTS and $1..$9 (missing args become empty)', () => {
    expect(expandCommandTemplate('Deploy $1 with $2', 'prod fast')).toBe('Deploy prod with fast');
    expect(expandCommandTemplate('All: $ARGUMENTS', 'a  b   c')).toBe('All: a  b   c');
    expect(expandCommandTemplate('[$1][$2][$9]', 'only')).toBe('[only][][]');
    expect(expandCommandTemplate('no placeholders', 'ignored')).toBe('no placeholders');
  });
});

describe('invocation resolution (#149)', () => {
  const preset: AgentPreset = {
    name: 'maker',
    description: '',
    hidden: false,
    systemPrompt: 'PRESET-SYSTEM-PROMPT',
    source: 'test',
    model: 'ollama/llama3.2',
  };

  it('plain command resolves to an NL invocation with expanded text', () => {
    writeCommand(path.join(cwd, '.codethon', 'commands'), 'greet.md', '---\ndescription: Greet\n---\nSay hello to $1.');
    const inv = resolveUserCommandInvocation('greet', 'world', { cwd, homeDir: home });
    expect(inv?.kind).toBe('nl');
    if (inv?.kind === 'nl') expect(inv.text).toBe('Say hello to world.');
  });

  it('agent frontmatter resolves to execute with preset context + model', () => {
    writeCommand(
      path.join(cwd, '.codethon', 'commands'),
      'buildit.md',
      ['---', 'agent: maker', '---', 'Build: $ARGUMENTS'].join('\n'),
    );
    const inv = resolveUserCommandInvocation('buildit', 'the thing', {
      cwd,
      homeDir: home,
      agentPresets: new Map([['maker', preset]]),
    });
    expect(inv?.kind).toBe('execute');
    if (inv?.kind === 'execute') {
      expect(inv.text).toBe('Build: the thing');
      expect(inv.executionContext).toBe('PRESET-SYSTEM-PROMPT');
      expect(inv.modelOverride).toEqual({ provider: 'ollama', modelId: 'llama3.2' });
    }
  });

  it('model-only frontmatter resolves to execute with model override', () => {
    writeCommand(
      path.join(cwd, '.codethon', 'commands'),
      'quick.md',
      ['---', 'model: ollama/llama3.2', '---', 'Quick: $1'].join('\n'),
    );
    const inv = resolveUserCommandInvocation('quick', 'check', { cwd, homeDir: home });
    expect(inv?.kind).toBe('execute');
    if (inv?.kind === 'execute') expect(inv.modelOverride).toEqual({ provider: 'ollama', modelId: 'llama3.2' });
  });

  it('unknown agent preset is a structured error; unknown command is null', () => {
    writeCommand(
      path.join(cwd, '.codethon', 'commands'),
      'buildit.md',
      ['---', 'agent: ghost', '---', 'Build it'].join('\n'),
    );
    const inv = resolveUserCommandInvocation('buildit', '', {
      cwd,
      homeDir: home,
      agentPresets: new Map([['maker', preset]]),
    });
    expect(inv?.kind).toBe('error');
    if (inv?.kind === 'error') expect(inv.message).toContain('maker');
    expect(resolveUserCommandInvocation('nope', '', { cwd, homeDir: home })).toBeNull();
  });
});

describe('ACP prompt expansion (#149)', () => {
  it('available_commands lists user commands and /name prompts expand', async () => {
    writeCommand(
      path.join(cwd, '.codethon', 'commands'),
      'greet.md',
      '---\ndescription: Greet someone\n---\nSay hello to $1 and build the thing and create out.txt',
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
      await waitFor((m) => m.id === 1, 'initialize response');
      send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd } });
      const created = await waitFor((m) => m.id === 2, 'session/new response');
      const sessionId = created.result.sessionId as string;

      const commandsUpdate = await waitFor(
        (m) => m.params?.update?.sessionUpdate === 'available_commands_update',
        'available_commands_update',
      );
      expect(commandsUpdate.params.update.availableCommands.map((c: any) => c.name)).toContain('greet');
      expect(commandsUpdate.params.update.availableCommands.map((c: any) => c.name)).toContain('compact');

      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: { sessionId, prompt: [{ type: 'text', text: '/greet world' }] },
      });
      const promptRes = await waitFor((m) => m.id === 3, 'prompt response');
      expect(promptRes.result.stopReason).toBe('end_turn');
      const allCaptured = mockState.captured.map((c) => c.join('\n')).join('\n---\n');
      expect(allCaptured).toContain('Say hello to world');
      expect(fs.readFileSync(path.join(cwd, 'out.txt'), 'utf-8')).toBe('hi');
    } finally {
      input.end();
      await Promise.race([runPromise, new Promise((r) => setTimeout(r, 3000))]);
    }
  }, 60_000);
});

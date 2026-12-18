import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = { content?: string; usage?: Usage; toolCall?: { id: string; tool: string; args: Record<string, unknown> } };

const mockState = vi.hoisted(() => ({ turns: [] as Turn[], captured: [] as string[][] }));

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

import { discoverAgentPresets, nextAgentName, parseAgentPresetFile } from '../src/agents/agent-presets';
import { JobLoop } from '../src/cil/job-loop';
import { ToolExecutor } from '../src/cil/tools';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

let tmp: string;
let project: string;
let home: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-plan-'));
  project = path.join(tmp, 'project');
  home = path.join(tmp, 'home');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(home, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  for (const name of fs.readdirSync(project)) {
    fs.rmSync(path.join(project, name), { recursive: true, force: true });
  }
});

const allowPort = { request: async () => true } as any;
const denyPort = { request: async () => false } as any;

describe('builtin build/plan presets (#198)', () => {
  it('discovers builtin build (full access) and plan (read-only)', () => {
    const presets = discoverAgentPresets({ cwd: project, homeDir: home, warn: () => {} });
    expect(presets.get('build')).toBeDefined();
    expect(presets.get('build')!.readonly).toBeFalsy();
    const plan = presets.get('plan');
    expect(plan).toBeDefined();
    expect(plan!.readonly).toBe(true);
    expect(plan!.source).toBe('builtin');
    expect(plan!.hidden).toBe(false);
  });

  it('file presets override builtins on name collision', () => {
    const dir = path.join(project, '.codethon', 'agents');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'plan.md'),
      '---\ndescription: My custom plan\n---\nCustom plan prompt.\n',
      'utf-8',
    );
    try {
      const presets = discoverAgentPresets({ cwd: project, homeDir: home, warn: () => {} });
      expect(presets.get('plan')!.description).toBe('My custom plan');
      expect(presets.get('plan')!.readonly).toBeFalsy();
    } finally {
      fs.rmSync(path.join(project, '.codethon'), { recursive: true, force: true });
    }
  });

  it('parses readonly: true from frontmatter', () => {
    const parsed = parseAgentPresetFile('---\nreadonly: true\n---\nBody\n', 'x', 'src');
    expect('preset' in parsed && parsed.preset.readonly).toBe(true);
    const plain = parseAgentPresetFile('---\ndescription: d\n---\nBody\n', 'y', 'src');
    expect('preset' in plain && plain.preset.readonly).toBeUndefined();
  });

  it('nextAgentName cycles in order and wraps', () => {
    const names = ['build', 'plan', 'reviewer'];
    expect(nextAgentName(names, null)).toBe('build');
    expect(nextAgentName(names, 'build')).toBe('plan');
    expect(nextAgentName(names, 'reviewer')).toBe('build');
    expect(nextAgentName(names, 'gone')).toBe('build');
    expect(nextAgentName([], 'build')).toBe('build');
  });
});

describe('executor read-only mode (#198)', () => {
  function executor(port: any = denyPort): ToolExecutor {
    const ex = new ToolExecutor(project, false, false, port);
    ex.readOnly = true;
    return ex;
  }

  it('denies write tools without touching disk', async () => {
    fs.writeFileSync(path.join(project, 'a.txt'), 'original\n', 'utf-8');
    const ex = executor();
    const w = await ex.execute({ id: '1', tool: 'write_file', args: { path: 'b.txt', content: 'x' } });
    expect(w.error).toContain('read-only');
    expect(fs.existsSync(path.join(project, 'b.txt'))).toBe(false);

    const e = await ex.execute({
      id: '2',
      tool: 'edit_file',
      args: { path: 'a.txt', oldString: 'original', newString: 'changed' },
    });
    expect(e.error).toContain('read-only');
    expect(fs.readFileSync(path.join(project, 'a.txt'), 'utf-8')).toBe('original\n');

    const p = await ex.execute({
      id: '3',
      tool: 'patch',
      args: { patchText: '*** Begin Patch\n*** Add File: c.txt\n+x\n*** End Patch\n' },
    });
    expect(p.error).toContain('read-only');
    expect(fs.existsSync(path.join(project, 'c.txt'))).toBe(false);
  });

  it('still allows reads', async () => {
    fs.writeFileSync(path.join(project, 'a.txt'), 'hello\n', 'utf-8');
    const r = await executor().execute({ id: '4', tool: 'read_file', args: { path: 'a.txt' } });
    expect(r.error).toBeUndefined();
    expect(r.output).toContain('hello');
  });

  it('run_command asks first in read-only mode (deny port blocks, allow port runs)', async () => {
    fs.writeFileSync(path.join(project, 'hello.mjs'), "console.log('ran');\n", 'utf-8');
    const denied = await executor(denyPort).execute({
      id: '5',
      tool: 'run_command',
      args: { command: 'node hello.mjs' },
    });
    expect(denied.error).toBeDefined();
    expect(denied.output ?? '').not.toContain('ran');

    const allowed = await executor(allowPort).execute({
      id: '6',
      tool: 'run_command',
      args: { command: 'node hello.mjs' },
    });
    expect(allowed.error).toBeUndefined();
    expect(allowed.output).toContain('ran');
  }, 30_000);
});

describe('plan preset through JobLoop subagents (#198)', () => {
  it('readonly preset child cannot write files', async () => {
    const presets = discoverAgentPresets({ cwd: project, homeDir: home, warn: () => {} });
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: 'write out.txt', agent: 'plan' } }, usage: U },
      {
        toolCall: { id: 'c1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } },
        usage: U,
      },
      { content: 'DONE: child attempted write', usage: U },
      { content: 'DONE: parent', usage: U },
    ];
    const loop = new JobLoop(project, 6, false, false, false, {}, { agentPresets: presets });
    await loop.execute('delegate a plan');
    expect(fs.existsSync(path.join(project, 'out.txt'))).toBe(false);
    const captured = mockState.captured.map((msgs) => msgs.join('\n')).join('\n---\n');
    expect(captured).toContain('read-only');
  }, 30_000);
});

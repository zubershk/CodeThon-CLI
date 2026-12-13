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

import {
  discoverAgentPresets,
  parseAgentPresetFile,
  parseModelRef,
  type AgentPreset,
} from '../src/agents/agent-presets';
import { JobLoop } from '../src/cil/job-loop';
import { SessionStore } from '../src/sessions/session-store';
import type { ApprovalPortRequest } from '../src/utils/approval-port';

const GOAL = 'build the thing and create out.txt';
const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

const tempDirs: string[] = [];
let testDir = '';
let homeDir = '';

function writePreset(base: string, rel: string, content: string): string {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
  return file;
}

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  mockState.modelIds = [];
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-agents-'));
  homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-agents-home-'));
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

describe('preset discovery (#150)', () => {
  it('parses frontmatter subset and body', () => {
    const parsed = parseAgentPresetFile(
      [
        '---',
        'description: "Reviews code"',
        'model: ollama/llama3.2',
        'maxIterations: 7',
        'hidden: true',
        '---',
        '',
        'You are a reviewer.',
      ].join('\n'),
      'reviewer',
      'src',
    );
    expect('preset' in parsed).toBe(true);
    if ('preset' in parsed) {
      expect(parsed.preset.description).toBe('Reviews code');
      expect(parsed.preset.model).toBe('ollama/llama3.2');
      expect(parsed.preset.maxIterations).toBe(7);
      expect(parsed.preset.hidden).toBe(true);
      expect(parsed.preset.systemPrompt).toBe('You are a reviewer.');
    }
    expect('error' in parseAgentPresetFile('---\nno end', 'x', 'src')).toBe(true);
    expect(parseModelRef('ollama/llama3.2')).toEqual({ provider: 'ollama', modelId: 'llama3.2' });
    expect(parseModelRef('nvidia/deepseek-ai/deepseek-v4-flash')).toEqual({
      provider: 'nvidia',
      modelId: 'deepseek-ai/deepseek-v4-flash',
    });
    expect(parseModelRef('noslash')).toBeNull();
  });

  it('discovers global + nested + nearest-wins; skips malformed with warning', () => {
    writePreset(path.join(homeDir, 'agents'), 'planner.md', '---\ndescription: Global planner\n---\nPlan things.');
    writePreset(
      path.join(testDir, '.codethon', 'agents'),
      'reviewer.md',
      '---\ndescription: Far reviewer\n---\nFar prompt.',
    );
    writePreset(
      path.join(testDir, '.codethon', 'agents', 'team'),
      'scanner.md',
      '---\ndescription: Nested scanner\n---\nScan deeply.',
    );
    writePreset(path.join(testDir, '.codethon', 'agents'), 'broken.md', '---\nunterminated');
    const sub = path.join(testDir, 'sub');
    fs.mkdirSync(sub, { recursive: true });
    writePreset(
      path.join(sub, '.codethon', 'agents'),
      'reviewer.md',
      '---\ndescription: Near reviewer\n---\nNear prompt.',
    );

    const warnings: string[] = [];
    const presets = discoverAgentPresets({ cwd: sub, homeDir, warn: (m) => warnings.push(m) });
    expect(presets.get('planner')?.systemPrompt).toBe('Plan things.');
    expect(presets.get('team/scanner')?.description).toBe('Nested scanner');
    expect(presets.get('reviewer')?.description).toBe('Near reviewer');
    expect(presets.has('broken')).toBe(false);
    expect(warnings.some((w) => w.includes('broken'))).toBe(true);
  });
});

function preset(patch: Partial<AgentPreset>): AgentPreset {
  return {
    name: 'maker',
    description: '',
    hidden: false,
    systemPrompt: '',
    source: 'test',
    ...patch,
  };
}

function writeAndVerifyTurns(parentTaskArgs: Record<string, unknown>): Turn[] {
  return [
    { toolCall: { id: '1', tool: 'task', args: parentTaskArgs }, usage: U },
    { toolCall: { id: 'c1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
    { toolCall: { id: 'c2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    { toolCall: { id: '2', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
    { toolCall: { id: '3', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
  ];
}

describe('task tool with presets (#150)', () => {
  it('preset system prompt, model, and budget reach the child', async () => {
    const presets = new Map([
      [
        'maker',
        preset({
          name: 'maker',
          systemPrompt: 'PRESET-MARKER you build files carefully.',
          model: 'ollama/llama3.2',
          maxIterations: 5,
        }),
      ],
    ]);
    mockState.turns = writeAndVerifyTurns({ prompt: GOAL, agent: 'maker' });
    const loop = new JobLoop(testDir, 40, false, false, false, {}, { agentPresets: presets });
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    const all = mockState.captured.map((c) => c.join('\n')).join('\n---\n');
    expect(all).toContain('PRESET-MARKER');
    expect(mockState.modelIds).toContain('llama3.2');
    expect(all).toContain('"success":true');
  }, 30_000);

  it('unknown preset returns structured error listing visible presets (hidden omitted)', async () => {
    const presets = new Map([
      ['maker', preset({ name: 'maker' })],
      ['secret', preset({ name: 'secret', hidden: true })],
    ]);
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: GOAL, agent: 'nope' } }, usage: U },
      { toolCall: { id: '2', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '3', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    ];
    const loop = new JobLoop(testDir, 40, false, false, false, {}, { agentPresets: presets });
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    const all = mockState.captured.map((c) => c.join('\n')).join('\n---\n');
    expect(all).toContain('Unknown agent preset');
    expect(all).toContain('maker');
    expect(all).not.toContain('secret');
  }, 30_000);

  it('deny preset refuses delegation without creating a child session', async () => {
    const store = new SessionStore('proj-preset-deny');
    const presets = new Map([['maker', preset({ name: 'maker', permission: 'deny' })]]);
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: GOAL, agent: 'maker' } }, usage: U },
      { toolCall: { id: '2', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '3', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    ];
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      { agentPresets: presets, subagentSessionStore: store },
    );
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    const all = mockState.captured.map((c) => c.join('\n')).join('\n---\n');
    expect(all).toContain('permission deny');
    expect(store.listSessions().filter((s) => s.kind === 'subagent')).toHaveLength(0);
  }, 30_000);

  it('ask preset routes launch approval through the port', async () => {
    const seen: ApprovalPortRequest[] = [];
    const presets = new Map([['maker', preset({ name: 'maker', permission: 'ask' })]]);
    mockState.turns = writeAndVerifyTurns({ prompt: GOAL, agent: 'maker' });
    const loop = new JobLoop(
      testDir,
      40,
      false,
      false,
      false,
      {},
      {
        agentPresets: presets,
        approvalPort: {
          request: async (req) => {
            seen.push(req);
            return true;
          },
        },
      },
    );
    const result = await loop.execute(GOAL);

    expect(result.success).toBe(true);
    expect(seen.some((r) => r.tool === 'task' && r.description.includes('maker'))).toBe(true);
  }, 30_000);
});

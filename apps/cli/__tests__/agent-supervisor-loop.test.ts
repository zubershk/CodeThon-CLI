import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

import { JobLoop } from '../src/cil/job-loop';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

let tmp: string;
let project: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-supervisor-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function loop(): JobLoop {
  return new JobLoop(project, 6, false, false, false, {}, {});
}

function allCaptured(): string {
  return mockState.captured.map((msgs) => msgs.join('\n')).join('\n---\n');
}

describe('supervisor through the loop (#219)', () => {
  it('named task with an unregistered dependency stays pending and is listed by task_status', async () => {
    mockState.turns = [
      {
        toolCall: {
          id: '1',
          tool: 'task',
          args: { name: 'child', prompt: 'do work', dependsOn: ['ghost'] },
        },
        usage: U,
      },
      { toolCall: { id: '2', tool: 'task_status', args: {} }, usage: U },
      { toolCall: { id: '3', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '4', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
      { content: 'DONE: parent finished', usage: U },
    ];
    const result = await loop().execute('build the supervisor demo and create out.txt');
    expect(result.success).toBe(true);
    const captured = allCaptured();
    // Immediate orchestrated handle (never blocks on the child).
    expect(captured).toContain('"orchestrated":true');
    expect(captured).toContain('"name":"child"');
    expect(captured).toContain('"status":"pending"');
    // task_status reports orchestrated agents alongside background ones.
    expect(captured).toContain('"agents"');
    expect(captured).toContain('ghost');
  }, 30_000);

  it('agent_message queues for a pending agent; blackboard write/read round-trips', async () => {
    mockState.turns = [
      {
        toolCall: {
          id: '1',
          tool: 'task',
          args: { name: 'child', prompt: 'do work', dependsOn: ['ghost'] },
        },
        usage: U,
      },
      { toolCall: { id: '2', tool: 'agent_message', args: { name: 'child', message: 'status?' } }, usage: U },
      { toolCall: { id: '3', tool: 'blackboard_write', args: { key: 'schema', value: 'users(id,email)' } }, usage: U },
      { toolCall: { id: '4', tool: 'blackboard_read', args: { key: 'schema' } }, usage: U },
      { toolCall: { id: '5', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '6', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
      { content: 'DONE: parent finished', usage: U },
    ];
    const result = await new JobLoop(project, 10, false, false, false, {}, {}).execute(
      'build the supervisor demo and create out.txt',
    );
    expect(result.success).toBe(true);
    const captured = allCaptured();
    // Queued, not delivered: the agent is still pending on its dependency.
    expect(captured).toContain('"delivered":false');
    expect(captured).toContain('"ok":true');
    expect(captured).toContain('users(id,email)');
  }, 30_000);

  it('task_status cancels a pending supervisor agent by name', async () => {
    mockState.turns = [
      {
        toolCall: {
          id: '1',
          tool: 'task',
          args: { name: 'child', prompt: 'do work', dependsOn: ['ghost'] },
        },
        usage: U,
      },
      { toolCall: { id: '2', tool: 'task_status', args: { agent: 'child', cancel: true } }, usage: U },
      { toolCall: { id: '3', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '4', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
      { content: 'DONE: parent finished', usage: U },
    ];
    const result = await new JobLoop(project, 10, false, false, false, {}, {}).execute(
      'build the supervisor demo and create out.txt',
    );
    expect(result.success).toBe(true);
    const captured = allCaptured();
    expect(captured).toContain('"cancelRequested":true');
    expect(captured).toContain('"status":"cancelled"');
    expect(captured).toContain('"ok":true');
  }, 30_000);

  it('duplicate agent names are refused with a structured error', async () => {
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { name: 'dup', prompt: 'x', dependsOn: ['ghost'] } }, usage: U },
      { toolCall: { id: '2', tool: 'task', args: { name: 'dup', prompt: 'y' } }, usage: U },
      { toolCall: { id: '3', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '4', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
      { content: 'DONE: parent finished', usage: U },
    ];
    const result = await loop().execute('build the supervisor demo and create out.txt');
    expect(result.success).toBe(true);
    expect(allCaptured()).toContain('"success":false');
    expect(allCaptured()).toMatch(/already exists/);
  }, 30_000);
});

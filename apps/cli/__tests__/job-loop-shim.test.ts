import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  responses: [] as string[],
  requests: [] as Array<{ messages: Array<{ role: string; content: string }> }>,
}));

vi.mock('../src/utils/config', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'ollama' as const,
      apiKey: '',
      model: 'codellama',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'ollama',
    supportsTools: false,
    generate: async (req: { messages: Array<{ role: string; content: string }> }) => {
      mockState.requests.push(req);
      return { content: mockState.responses.shift() || 'DONE: fallback' };
    },
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { JobLoop } from '../src/cil/job-loop';
import { formatTextToolDefinitions, parseTextToolCalls } from '../src/cil/text-tool-protocol';

let testDir: string;

beforeAll(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-shim-'));
});

afterAll(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

beforeEach(() => {
  mockState.responses = [];
  mockState.requests = [];
});

describe('parseTextToolCalls', () => {
  it('parses single-line TOOL_CALL JSON and skips malformed entries', () => {
    const content = [
      'TOOL_CALL: {"id":"1","tool":"read_file","args":{"path":"a.ts"}}',
      'TOOL_CALL: {not json}',
      'TOOL_CALL: {"id":"2","tool":"write_file","args":{"path":"b.txt","content":"hi"}}',
    ].join('\n');
    expect(parseTextToolCalls(content)).toEqual([
      { id: '1', tool: 'read_file', args: { path: 'a.ts' } },
      { id: '2', tool: 'write_file', args: { path: 'b.txt', content: 'hi' } },
    ]);
  });

  it('renders tool definitions for the prompt section', () => {
    const rendered = formatTextToolDefinitions();
    expect(rendered).toContain('write_file');
    expect(rendered).toContain('path');
    expect(rendered).toContain('content');
  });
});

describe('JobLoop text shim', () => {
  it('injects the protocol section and completes a task via text tool calls', async () => {
    mockState.responses = [
      'TOOL_CALL: {"id":"1","tool":"write_file","args":{"path":"shim.txt","content":"via shim"}}',
    ];
    const statuses: Array<{ phase: string; description: string }> = [];
    const loop = new JobLoop(testDir, 5);
    const result = await loop.execute('make a txt file named shim.txt', status => {
      statuses.push({ phase: status.phase, description: status.description });
    });

    expect(result.success).toBe(true);
    expect(fs.readFileSync(path.join(testDir, 'shim.txt'), 'utf-8')).toBe('via shim');
    expect(statuses.some(s => s.description.includes('Text tool protocol fallback'))).toBe(true);

    const system = mockState.requests[0].messages.find(m => m.role === 'system');
    expect(system?.content).toContain('TEXT TOOL PROTOCOL');
    expect(system?.content).toContain('write_file');
  });
});

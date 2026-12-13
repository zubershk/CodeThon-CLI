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
  compactionBufferPercent,
  findLayeredConfigFiles,
  loadLayeredConfig,
  mergeConfigs,
  outputReserveForConfig,
  parseJsonc,
  stripJsonc,
  toolOutputMaxChars,
} from '../src/utils/layered-config';
import { JobLoop } from '../src/cil/job-loop';
import { McpClient } from '../src/mcp/mcp-client';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const LONG_FIXTURE = path.join(__dirname, 'fixtures', 'long-output.mjs');
const ECHO_FIXTURE = path.join(__dirname, 'fixtures', 'mcp-echo-server.mjs');

const tempDirs: string[] = [];
let cwd = '';
let home = '';

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-layered-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-layered-home-'));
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

function writeLayer(base: string, rel: string, content: string): void {
  const file = path.join(base, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content, 'utf-8');
}

describe('JSONC parsing (#152)', () => {
  it('strips comments and trailing commas but preserves strings', () => {
    const text = `{
      // line comment
      "url": "https://example.com/a,b}c",
      /* block */ "list": [1, 2,],
      "nested": { "x": 1, },
    }`;
    const parsed = parseJsonc(text) as any;
    expect(parsed.url).toBe('https://example.com/a,b}c');
    expect(parsed.list).toEqual([1, 2]);
    expect(parsed.nested).toEqual({ x: 1 });
    expect(stripJsonc('"a // not comment"')).toBe('"a // not comment"');
  });
});

describe('merge + discovery (#152)', () => {
  it('mergeConfigs: scalars override, objects deep-merge, arrays concat', () => {
    const merged = mergeConfigs(
      { a: 1, arr: [1], obj: { x: 1, y: 2 } },
      { a: 9, arr: [2], obj: { y: 3, z: 4 } },
    ) as any;
    expect(merged).toEqual({ a: 9, arr: [1, 2], obj: { x: 1, y: 3, z: 4 } });
  });

  it('layers global < far project < near project; malformed layer skipped', () => {
    writeLayer(home, 'codethon.jsonc', '{ "toolOutput": { "maxChars": 5000 }, "who": "global" }');
    writeLayer(path.join(cwd, '.codethon'), 'codethon.jsonc', '{ "who": "far", "arr": [1] }');
    const sub = path.join(cwd, 'sub');
    writeLayer(path.join(sub, '.codethon'), 'codethon.jsonc', '{ "arr": [2] }');
    writeLayer(path.join(sub, 'sub2', '.codethon'), 'codethon.jsonc', '{broken');

    const files = findLayeredConfigFiles(sub, home);
    expect(files).toHaveLength(3);
    expect(files[2]).toContain(path.join('sub', '.codethon', 'codethon.jsonc'));

    const warnings: string[] = [];
    const { config, sources } = loadLayeredConfig({ cwd: sub, homeDir: home, warn: (m) => warnings.push(m) });
    expect(sources).toHaveLength(3);
    expect(config.who).toBe('far');
    expect(config.toolOutput?.maxChars).toBe(5000);
    expect((config as any).arr).toEqual([1, 2]);
    expect(warnings).toEqual([]);
  });

  it('malformed layer warns and is skipped, other layers still apply', () => {
    writeLayer(path.join(cwd, '.codethon'), 'codethon.jsonc', '{broken json');
    writeLayer(home, 'codethon.jsonc', '{ "toolOutput": { "maxChars": 1234 } }');
    const warnings: string[] = [];
    const { config } = loadLayeredConfig({ cwd, homeDir: home, warn: (m) => warnings.push(m) });
    expect(config.toolOutput?.maxChars).toBe(1234);
    expect(warnings.some((w) => w.includes('malformed'))).toBe(true);
  });

  it('substitutes {env:} and {file:} values; missing env warns and empties', () => {
    process.env.CODETHON_TEST_LAYERED = 'from-env';
    const secretFile = path.join(cwd, 'secret.txt');
    fs.writeFileSync(secretFile, 'file-secret-value\n', 'utf-8');
    writeLayer(
      path.join(cwd, '.codethon'),
      'codethon.jsonc',
      '{ "a": "{env:CODETHON_TEST_LAYERED}", "b": "{file:../secret.txt}", "c": "{env:CODETHON_MISSING_XYZ}" }',
    );
    const warnings: string[] = [];
    try {
      const { config } = loadLayeredConfig({ cwd, homeDir: home, warn: (m) => warnings.push(m) });
      expect((config as any).a).toBe('from-env');
      expect((config as any).b).toBe('file-secret-value');
      expect((config as any).c).toBe('');
      expect(warnings.some((w) => w.includes('CODETHON_MISSING_XYZ'))).toBe(true);
    } finally {
      delete process.env.CODETHON_TEST_LAYERED;
    }
  });
});

describe('config helpers (#152)', () => {
  it('compactionBufferPercent validates range', () => {
    expect(compactionBufferPercent({ compaction: { bufferPercent: 10 } })).toBe(10);
    expect(compactionBufferPercent({ compaction: { bufferPercent: 4 } })).toBeUndefined();
    expect(compactionBufferPercent({ compaction: { bufferPercent: 51 } })).toBeUndefined();
    expect(compactionBufferPercent({})).toBeUndefined();
  });

  it('outputReserveForConfig: percent of window clamped, else fallback', () => {
    expect(outputReserveForConfig({ compaction: { bufferPercent: 10 } }, 128_000)).toBe(12_800);
    expect(outputReserveForConfig({ compaction: { bufferPercent: 50 } }, 200_000)).toBe(20_000);
    expect(outputReserveForConfig({}, 128_000)).toBe(4000);
    expect(outputReserveForConfig({ compaction: { bufferPercent: 99 } }, 128_000)).toBe(4000);
  });

  it('toolOutputMaxChars validates range', () => {
    expect(toolOutputMaxChars({ toolOutput: { maxChars: 300 } })).toBe(300);
    expect(toolOutputMaxChars({ toolOutput: { maxChars: 50 } })).toBeUndefined();
    expect(toolOutputMaxChars({})).toBeUndefined();
  });
});

describe('tool-output cap consumers (#152)', () => {
  it('JobLoop applies toolOutput.maxChars to tool results in conversation', async () => {
    writeLayer(path.join(cwd, '.codethon'), 'codethon.jsonc', '{ "toolOutput": { "maxChars": 300 } }');
    mockState.turns = [
      { toolCall: { id: '1', tool: 'run_command', args: { command: `node ${LONG_FIXTURE}` } }, usage: U },
      { toolCall: { id: '2', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '3', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    ];
    const loop = new JobLoop(cwd, 40, false, false, false, {}, {});
    const result = await loop.execute('build the thing and create out.txt');
    expect(result.success).toBe(true);
    const all = mockState.captured.map((c) => c.join('\n')).join('\n---\n');
    expect(all).toContain('(truncated,');
    expect(all).not.toContain('x'.repeat(400));
  }, 60_000);

  it('McpClient honors maxOutputChars from layered config', async () => {
    const client = new McpClient(
      { name: 'echo', command: process.execPath, args: [ECHO_FIXTURE], env: {}, permission: 'allow' },
      { maxOutputChars: 100 },
    );
    try {
      await client.start();
      const res = await client.callTool('echo', { text: 'y'.repeat(5000) });
      expect(res.output.length).toBeLessThan(200);
      expect(res.output).toContain('[truncated');
    } finally {
      await client.dispose();
    }
  }, 30_000);
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Media reads (#200): read_file attaches image parts for vision models
 * (png/jpg/gif/webp, capped), refuses binaries/PDFs explicitly, and
 * the provider converts tool-role images to native content parts —
 * degrading to an explicit note on non-vision models, never silently.
 */

const aiMocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  streamText: vi.fn(),
  generateObject: vi.fn(),
}));

vi.mock('ai', () => ({
  generateText: aiMocks.generateText,
  streamText: aiMocks.streamText,
  generateObject: aiMocks.generateObject,
  tool: (cfg: unknown) => cfg,
  jsonSchema: (schema: unknown) => schema,
}));

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = { content?: string; usage?: Usage; toolCall?: { id: string; tool: string; args: Record<string, unknown> } };

const loopMock = vi.hoisted(() => ({ turns: [] as Turn[], captured: [] as any[][] }));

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

vi.mock('../src/llm/index', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/llm/index')>();
  return {
    ...actual,
    createProvider: () => ({
      name: 'mock',
      supportsTools: true,
      getCost: () => 0,
      streamEvents: async function* (req: { messages: any[] }) {
        loopMock.captured.push(req.messages);
        const turn = loopMock.turns.shift() ?? { content: 'DONE: fallback' };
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
  };
});

import { JobLoop } from '../src/cil/job-loop';
import { createProvider } from '../src/llm/providers/index';
import { ToolExecutor, mediaTypeForPath } from '../src/cil/tools';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);

let tmp: string;
let project: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-media-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  aiMocks.generateText.mockReset();
  aiMocks.streamText.mockReset();
  loopMock.turns = [];
  loopMock.captured = [];
  for (const name of fs.readdirSync(project)) {
    fs.rmSync(path.join(project, name), { recursive: true, force: true });
  }
});

function executor(): ToolExecutor {
  return new ToolExecutor(project);
}

describe('read_file media (#200)', () => {
  it('mediaTypeForPath maps image extensions only', () => {
    expect(mediaTypeForPath('a.png')).toBe('image/png');
    expect(mediaTypeForPath('a.jpg')).toBe('image/jpeg');
    expect(mediaTypeForPath('a.jpeg')).toBe('image/jpeg');
    expect(mediaTypeForPath('a.gif')).toBe('image/gif');
    expect(mediaTypeForPath('a.webp')).toBe('image/webp');
    expect(mediaTypeForPath('a.PNG')).toBe('image/png');
    expect(mediaTypeForPath('a.txt')).toBeUndefined();
    expect(mediaTypeForPath('a.pdf')).toBeUndefined();
    expect(mediaTypeForPath('a.bin')).toBeUndefined();
  });

  it('attaches a PNG as an image part with matching bytes', async () => {
    fs.writeFileSync(path.join(project, 'pic.png'), PNG_BYTES);
    const result = await executor().execute({ id: '1', tool: 'read_file', args: { path: 'pic.png' } });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('image');
    expect(result.images).toHaveLength(1);
    expect(result.images![0].mediaType).toBe('image/png');
    expect(Buffer.from(result.images![0].data!, 'base64').equals(PNG_BYTES)).toBe(true);
  });

  it('refuses oversize images explicitly', async () => {
    fs.writeFileSync(path.join(project, 'big.png'), Buffer.alloc(5 * 1024 * 1024 + 1, 1));
    const result = await executor().execute({ id: '2', tool: 'read_file', args: { path: 'big.png' } });
    expect(result.error).toMatch(/too large/i);
    expect(result.images).toBeUndefined();
  });

  it('refuses PDFs with an explicit unsupported message', async () => {
    fs.writeFileSync(path.join(project, 'doc.pdf'), Buffer.from('%PDF-1.4 fake'));
    const result = await executor().execute({ id: '3', tool: 'read_file', args: { path: 'doc.pdf' } });
    expect(result.error).toMatch(/pdf/i);
    expect(result.error).toMatch(/not supported|unsupported/i);
  });

  it('refuses binary files instead of returning garbage', async () => {
    fs.writeFileSync(path.join(project, 'blob.bin'), Buffer.from([1, 0, 2, 0, 3, 4]));
    const result = await executor().execute({ id: '4', tool: 'read_file', args: { path: 'blob.bin' } });
    expect(result.error).toMatch(/binary/i);
  });

  it('text reads are unchanged', async () => {
    fs.writeFileSync(path.join(project, 'note.txt'), 'hello\nworld\n', 'utf-8');
    const result = await executor().execute({ id: '5', tool: 'read_file', args: { path: 'note.txt' } });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('hello');
    expect(result.images).toBeUndefined();
  });
});

describe('provider tool-image conversion (#200)', () => {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const img = { mediaType: 'image/png', data: 'aGVsbG8=' };

  it('vision model: tool result carries native image content parts', async () => {
    aiMocks.generateText.mockResolvedValue({ text: 'seen', usage });
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'test-key' }) as any;
    expect(p.supportsImages).toBe(true);
    await p.generate({
      messages: [
        { role: 'tool', content: 'pic.png (image attached)', toolCallId: 't1', toolName: 'read_file', images: [img] },
      ],
    });
    const messages = aiMocks.generateText.mock.calls[0][0].messages;
    const output = messages[0].content[0].output;
    expect(output.type).toBe('content');
    expect(output.value.some((part: any) => part.type === 'image' && part.image === 'aGVsbG8=')).toBe(true);
    expect(output.value.some((part: any) => part.type === 'text' && part.text.includes('pic.png'))).toBe(true);
  });

  it('non-vision model: tool images degrade to an explicit note, bytes never sent', async () => {
    aiMocks.generateText.mockResolvedValue({ text: 'noted', usage });
    const p = createProvider({ provider: 'groq', modelId: 'llama-3.3-70b-versatile', apiKey: 'test-key' }) as any;
    expect(p.supportsImages).toBe(false);
    await p.generate({
      messages: [
        { role: 'tool', content: 'pic.png (image attached)', toolCallId: 't1', toolName: 'read_file', images: [img] },
      ],
    });
    const messages = aiMocks.generateText.mock.calls[0][0].messages;
    const output = messages[0].content[0].output;
    expect(output.type).toBe('text');
    expect(output.value).toContain('[image content omitted');
    expect(JSON.stringify(messages)).not.toContain('aGVsbG8=');
  });
});

describe('JobLoop native tool images (#200)', () => {
  it('attaches read images to the tool message', async () => {
    fs.writeFileSync(path.join(project, 'pic.png'), PNG_BYTES);
    loopMock.turns = [
      { toolCall: { id: '1', tool: 'read_file', args: { path: 'pic.png' } }, usage: U },
      { content: 'DONE: saw the image', usage: U },
    ];
    const loop = new JobLoop(project, 4, false, false, false, {}, {});
    await loop.execute('look at pic.png');
    const secondGen = loopMock.captured[1] ?? [];
    const toolMsg = secondGen.find((m: any) => m.role === 'tool');
    expect(toolMsg).toBeDefined();
    expect(toolMsg.images).toHaveLength(1);
    expect(toolMsg.images[0].mediaType).toBe('image/png');
  }, 30_000);
});

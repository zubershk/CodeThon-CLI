import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  streamText: vi.fn(),
  generateObject: vi.fn(),
}));

vi.mock('ai', () => ({
  generateText: mocks.generateText,
  streamText: mocks.streamText,
  generateObject: mocks.generateObject,
  tool: (cfg: unknown) => cfg,
  jsonSchema: (schema: unknown) => schema,
}));

import { createProvider } from '../src/llm/providers/index';
import type { ProviderType } from '../src/llm/providers/index';

beforeEach(() => {
  mocks.generateText.mockReset();
  mocks.streamText.mockReset();
});

describe('createProvider defaults', () => {
  const defaults: Array<[ProviderType, string]> = [
    ['openai', 'gpt-4o-mini'],
    ['anthropic', 'claude-3-5-sonnet-20241022'],
    ['groq', 'mixtral-8x7b-32768'],
    ['deepseek', 'deepseek-chat'],
    ['together', 'meta-llama/Llama-3.3-70B-Instruct-Turbo'],
    ['nvidia', 'nvidia/llama-3.3-nemotron-super-49b-v1'],
    ['ollama', 'neural-chat'],
  ];

  for (const [provider, modelId] of defaults) {
    it(`defaults ${provider} to ${modelId}`, () => {
      const p = createProvider({ provider, modelId: '', apiKey: 'test-key' }) as any;
      expect(p.name).toBe(provider);
      expect(p.modelId).toBe(modelId);
    });
  }

  it('local-server uses the configured model', () => {
    const p = createProvider({ provider: 'local-server', modelId: 'my-local-model' }) as any;
    expect(p.name).toBe('local-server');
    expect(p.modelId).toBe('my-local-model');
  });
});

describe('AiSdkProvider generate/stream', () => {
  it('maps messages and usage through generateText', async () => {
    mocks.generateText.mockResolvedValue({
      text: 'hello',
      usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    });
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'test-key' });

    const result = await p.generate({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
      temperature: 0.2,
      maxTokens: 100,
    });

    expect(result.content).toBe('hello');
    expect(result.usage).toEqual({ promptTokens: 10, completionTokens: 5, totalTokens: 15 });
    expect(mocks.generateText).toHaveBeenCalledWith(expect.objectContaining({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
      maxOutputTokens: 100,
    }));
  });

  it('yields text deltas from streamText', async () => {
    mocks.streamText.mockReturnValue({
      textStream: (async function* () {
        yield 'he';
        yield 'llo';
      })(),
      fullStream: (async function* () {
        yield { type: 'text-delta', text: 'he' };
        yield { type: 'text-delta', text: 'llo' };
        yield { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } };
      })(),
    });
    const p = createProvider({ provider: 'anthropic', modelId: 'claude-3-5-sonnet-20241022', apiKey: 'test-key' });

    const chunks: string[] = [];
    for await (const chunk of p.stream!({ messages: [{ role: 'user', content: 'hi' }] })) {
      chunks.push(chunk);
    }
    expect(chunks.join('')).toBe('hello');
  });

  it('wraps provider errors with status preserved for formatApiError parsing', async () => {
    mocks.generateText.mockRejectedValue(Object.assign(new Error('bad key'), { statusCode: 401 }));
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'bad' });
    await expect(p.generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(/OpenAI API error 401: bad key/);
  });
});

describe('cost and token counting', () => {
  it('keeps per-provider cost tables', () => {
    const openai = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' });
    expect(openai.getCost(1_000_000, 1_000_000)).toBeCloseTo(0.75);
    const ollama = createProvider({ provider: 'ollama', modelId: 'neural-chat' });
    expect(ollama.getCost(1_000_000, 1_000_000)).toBe(0);
  });

  it('keeps the anthropic token heuristic distinct', () => {
    const anthropic = createProvider({ provider: 'anthropic', modelId: 'claude-3-5-sonnet-20241022', apiKey: 'k' });
    const openai = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' });
    expect(anthropic.countTokens('x'.repeat(350))).toBe(100);
    expect(openai.countTokens('x'.repeat(400))).toBe(100);
  });
});

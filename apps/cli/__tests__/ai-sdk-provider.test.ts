import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  generateText: vi.fn(),
  streamText: vi.fn(),
  generateObject: vi.fn(),
  openaiCompatible: vi.fn(() => {
    const modelFn = vi.fn((modelId: string) => ({ modelId, __openaiCompatibleModel: true }));
    return Object.assign(modelFn, { chatModel: modelFn, languageModel: modelFn });
  }),
}));

vi.mock('ai', () => ({
  generateText: mocks.generateText,
  streamText: mocks.streamText,
  generateObject: mocks.generateObject,
  tool: (cfg: unknown) => cfg,
  jsonSchema: (schema: unknown) => schema,
}));

vi.mock('@ai-sdk/openai-compatible', () => ({
  createOpenAICompatible: mocks.openaiCompatible,
}));

import { createProvider } from '../src/llm/providers/index';
import type { ProviderType } from '../src/llm/providers/index';
import { splitSystemMessages } from '../src/llm/providers/ai-sdk';

beforeEach(() => {
  mocks.generateText.mockReset();
  mocks.streamText.mockReset();
  mocks.openaiCompatible.mockClear();
});

describe('createProvider defaults', () => {
  const defaults: Array<[ProviderType, string]> = [
    ['openai', 'gpt-4o'],
    ['anthropic', 'claude-sonnet-4-20250514'],
    ['groq', 'llama-3.3-70b-versatile'],
    ['deepseek', 'deepseek-chat'],
    ['together', 'meta-llama/Llama-3.3-70B-Instruct-Turbo'],
    ['nvidia', 'z-ai/glm-5.3-flash'],
    ['ollama', 'llama3.2'],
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
    expect(mocks.generateText).toHaveBeenCalledWith(
      expect.objectContaining({
        // #316: system messages go through `instructions`, never `messages`.
        instructions: 'sys',
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputTokens: 100,
      }),
    );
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
    await expect(p.generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      /OpenAI API error 401: bad key/,
    );
  });
});

describe('image parts mapping (#168)', () => {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };
  const img = { mediaType: 'image/png', data: 'aGVsbG8=' };

  it('vision model: images become native image parts alongside text', async () => {
    mocks.generateText.mockResolvedValue({ text: 'seen', usage });
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'test-key' }) as any;
    expect(p.supportsImages).toBe(true);
    await p.generate({ messages: [{ role: 'user', content: 'look', images: [img] }] });
    expect(mocks.generateText.mock.calls[0][0].messages).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', image: 'aGVsbG8=', mediaType: 'image/png' },
        ],
      },
    ]);
  });

  it('non-vision model: images degrade to an explicit note part, never silent', async () => {
    mocks.generateText.mockResolvedValue({ text: 'noted', usage });
    const p = createProvider({ provider: 'groq', modelId: 'llama-3.3-70b-versatile', apiKey: 'test-key' }) as any;
    expect(p.supportsImages).toBe(false);
    await p.generate({ messages: [{ role: 'user', content: 'look', images: [img] }] });
    const messages = mocks.generateText.mock.calls[0][0].messages;
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toHaveLength(2);
    expect(messages[0].content[1].type).toBe('text');
    expect(messages[0].content[1].text).toContain('[image content omitted');
    expect(messages[0].content[1].text).toContain('does not support image input');
    expect(JSON.stringify(messages)).not.toContain('aGVsbG8=');
  });

  it('anthropic: remote URL images degrade (base64 only), data images pass through', async () => {
    mocks.generateText.mockResolvedValue({ text: 'ok', usage });
    const p = createProvider({
      provider: 'anthropic',
      modelId: 'claude-3-5-sonnet-20241022',
      apiKey: 'test-key',
    }) as any;
    expect(p.supportsImages).toBe(true);
    await p.generate({
      messages: [{ role: 'user', content: 'see', images: [{ url: 'https://example.test/x.png' }, img] }],
    });
    const content = mocks.generateText.mock.calls[0][0].messages[0].content;
    const texts = content
      .filter((c: any) => c.type === 'text')
      .map((c: any) => c.text)
      .join('\n');
    expect(texts).toContain('not sent to Anthropic');
    expect(content.some((c: any) => c.type === 'image' && c.image === 'aGVsbG8=')).toBe(true);
  });

  it('oversized embedded image degrades at the mapping boundary', async () => {
    mocks.generateText.mockResolvedValue({ text: 'ok', usage });
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'test-key' });
    await p.generate({
      messages: [{ role: 'user', content: 'big', images: [{ mediaType: 'image/png', data: 'A'.repeat(7_000_000) }] }],
    });
    const messages = mocks.generateText.mock.calls[0][0].messages;
    expect(JSON.stringify(messages)).not.toContain('AAAA');
    expect(messages[0].content[1].text).toContain('byte cap');
  });

  it('CODETHON_MODEL_SUPPORTS_IMAGES overrides capability both ways', () => {
    const saved = process.env.CODETHON_MODEL_SUPPORTS_IMAGES;
    try {
      process.env.CODETHON_MODEL_SUPPORTS_IMAGES = '1';
      expect(
        (createProvider({ provider: 'groq', modelId: 'llama-3.3-70b-versatile', apiKey: 'k' }) as any).supportsImages,
      ).toBe(true);
      process.env.CODETHON_MODEL_SUPPORTS_IMAGES = '0';
      expect((createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' }) as any).supportsImages).toBe(
        false,
      );
    } finally {
      if (saved === undefined) delete process.env.CODETHON_MODEL_SUPPORTS_IMAGES;
      else process.env.CODETHON_MODEL_SUPPORTS_IMAGES = saved;
    }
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

describe('prompt cache providerOptions (#79)', () => {
  const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

  it('passes ephemeral cacheControl for anthropic generate', async () => {
    mocks.generateText.mockResolvedValue({ text: 'hi', usage });
    const p = createProvider({ provider: 'anthropic', modelId: 'claude-sonnet-4-20250514', apiKey: 'test-key' });
    await p.generate({
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
    });
    expect(mocks.generateText.mock.calls[0][0].providerOptions).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral' } },
    });
  });

  it('omits providerOptions for non-anthropic providers', async () => {
    mocks.generateText.mockResolvedValue({ text: 'hi', usage });
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'test-key' });
    await p.generate({ messages: [{ role: 'user', content: 'hi' }] });
    expect(mocks.generateText.mock.calls[0][0].providerOptions).toBeUndefined();
  });

  it('passes cacheControl on the streaming path too', async () => {
    mocks.streamText.mockReturnValue({
      fullStream: (async function* () {
        yield { type: 'finish', finishReason: 'stop', totalUsage: usage };
      })(),
    });
    const p = createProvider({ provider: 'anthropic', modelId: 'claude-sonnet-4-20250514', apiKey: 'test-key' });
    for await (const _event of p.streamEvents!({ messages: [{ role: 'user', content: 'hi' }] })) {
      /* drain */
    }
    expect(mocks.streamText.mock.calls[0][0].providerOptions).toEqual({
      anthropic: { cacheControl: { type: 'ephemeral' } },
    });
  });

  it('respects the CODETHON_PROMPT_CACHE=0 opt-out', async () => {
    process.env.CODETHON_PROMPT_CACHE = '0';
    try {
      mocks.generateText.mockResolvedValue({ text: 'hi', usage });
      const p = createProvider({ provider: 'anthropic', modelId: 'claude-sonnet-4-20250514', apiKey: 'test-key' });
      await p.generate({ messages: [{ role: 'user', content: 'hi' }] });
      expect(mocks.generateText.mock.calls[0][0].providerOptions).toBeUndefined();
    } finally {
      delete process.env.CODETHON_PROMPT_CACHE;
    }
  });
});

describe('OpenAI-compatible client wiring', () => {
  it('creates the NVIDIA client with includeUsage so streams emit usage', () => {
    createProvider({ provider: 'nvidia', modelId: 'z-ai/glm-5.3-flash', apiKey: 'nvapi-test' });
    expect(mocks.openaiCompatible).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'nvidia', includeUsage: true }),
    );
  });

  it('enables includeUsage for the other OpenAI-compatible providers too', () => {
    for (const provider of ['groq', 'deepseek', 'together', 'ollama', 'local-server'] as const) {
      mocks.openaiCompatible.mockClear();
      createProvider({ provider, modelId: 'some-model', apiKey: 'k' });
      expect(mocks.openaiCompatible).toHaveBeenCalledWith(expect.objectContaining({ includeUsage: true }));
    }
  });

  it('passes the resolved model id to the compatible model factory', () => {
    const p = createProvider({ provider: 'nvidia', modelId: 'nemotron-3-ultra#high', apiKey: 'k' }) as any;
    expect(p.modelId).toBe('nemotron-3-ultra');
    const factory = mocks.openaiCompatible.mock.results[0]?.value as unknown as ReturnType<typeof vi.fn>;
    expect(factory).toHaveBeenCalledWith('nemotron-3-ultra');
  });
});

describe('provider error mapping for throttling', () => {
  it('classifies a nested RetryError lastError 429 as a retryable rate limit', async () => {
    const nested = Object.assign(new Error('Too Many Requests'), { statusCode: 429 });
    const retryError = Object.assign(new Error('Failed after retries'), {
      name: 'AI_RetryError',
      lastError: nested,
      errors: [nested],
    });
    mocks.generateText.mockRejectedValue(retryError);
    const p = createProvider({ provider: 'nvidia', modelId: 'z-ai/glm-5.3-flash', apiKey: 'k' });
    await expect(p.generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({
      name: 'ProviderError',
      statusCode: 429,
      retryable: true,
    });
  });

  it('recovers a 429 from message text when no status is present anywhere', async () => {
    const cause = new Error('upstream says Too Many Requests, slow down');
    const top = Object.assign(new Error('request failed'), { cause });
    mocks.generateText.mockRejectedValue(top);
    const p = createProvider({ provider: 'nvidia', modelId: 'z-ai/glm-5.3-flash', apiKey: 'k' });
    await expect(p.generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({
      statusCode: 429,
      retryable: true,
    });
  });

  it('extracts the real reason from an empty-message error with a JSON responseBody', async () => {
    const apiError = Object.assign(new Error(''), {
      statusCode: 403,
      responseBody: '{"status":403,"title":"Forbidden","detail":"Authorization failed"}',
    });
    mocks.generateText.mockRejectedValue(apiError);
    const p = createProvider({ provider: 'nvidia', modelId: 'z-ai/glm-5.3-flash', apiKey: 'k' });
    await expect(p.generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toThrow(
      /403[\s\S]*Authorization failed/,
    );
  });

  it('keeps non-retryable 401 auth errors non-retryable', async () => {
    mocks.generateText.mockRejectedValue(Object.assign(new Error('invalid api key'), { statusCode: 401 }));
    const p = createProvider({ provider: 'nvidia', modelId: 'z-ai/glm-5.3-flash', apiKey: 'bad' });
    await expect(p.generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({
      statusCode: 401,
      retryable: false,
    });
  });
});

describe('splitSystemMessages (#316)', () => {
  const msg = (role: 'system' | 'user' | 'assistant', content: string) => ({ role, content }) as any;

  it('moves the system prompt to instructions', () => {
    const { instructions, messages } = splitSystemMessages([msg('system', 'be nice'), msg('user', 'hi')]);
    expect(instructions).toBe('be nice');
    expect(messages.map((m) => m.role)).toEqual(['user']);
  });

  it('joins multiple system messages and drops empty ones', () => {
    const { instructions } = splitSystemMessages([msg('system', 'a'), msg('system', '  '), msg('system', 'b')]);
    expect(instructions).toBe('a\n\nb');
  });

  it('returns no instructions and preserves order without system messages', () => {
    const { instructions, messages } = splitSystemMessages([
      msg('user', 'u'),
      msg('assistant', 'a'),
      msg('user', 'u2'),
    ]);
    expect(instructions).toBeUndefined();
    expect(messages.map((m) => m.content)).toEqual(['u', 'a', 'u2']);
  });
});

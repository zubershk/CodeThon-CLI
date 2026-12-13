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
import { ProviderError } from '../src/llm/providers/errors';
import type { LLMStreamEvent } from '../src/llm/providers/index';

beforeEach(() => {
  mocks.generateText.mockReset();
  mocks.streamText.mockReset();
  mocks.generateObject.mockReset();
});

function streamResult(parts: unknown[]) {
  return {
    fullStream: (async function* () {
      for (const part of parts) yield part;
    })(),
    textStream: (async function* () {
      for (const part of parts as Array<{ type: string; text?: string }>) {
        if (part.type === 'text-delta' && part.text) yield part.text;
      }
    })(),
  };
}

describe('streamEvents', () => {
  it('yields text, tool-call and finish events with usage', async () => {
    mocks.streamText.mockReturnValue(
      streamResult([
        { type: 'text-delta', text: 'hi' },
        { type: 'tool-call', toolCallId: 'call-1', toolName: 'read_file', input: { path: 'x.ts' } },
        { type: 'finish', finishReason: 'tool-calls', totalUsage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } },
      ]),
    );
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' });

    const events: LLMStreamEvent[] = [];
    for await (const event of p.streamEvents!({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(event);
    }

    expect(events).toEqual([
      { type: 'text', text: 'hi' },
      { type: 'tool-call', toolCallId: 'call-1', toolName: 'read_file', input: { path: 'x.ts' } },
      { type: 'finish', finishReason: 'tool-calls', usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 } },
    ]);
  });

  it('yields a typed error event for provider error parts', async () => {
    mocks.streamText.mockReturnValue(
      streamResult([
        { type: 'text-delta', text: 'partial' },
        { type: 'error', error: Object.assign(new Error('server exploded'), { statusCode: 503 }) },
      ]),
    );
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' });

    const events: LLMStreamEvent[] = [];
    for await (const event of p.streamEvents!({ messages: [{ role: 'user', content: 'hi' }] })) {
      events.push(event);
    }

    expect(events.map((e) => e.type)).toEqual(['text', 'error']);
    const errorEvent = events[1] as Extract<LLMStreamEvent, { type: 'error' }>;
    expect(errorEvent.error).toBeInstanceOf(ProviderError);
    expect((errorEvent.error as ProviderError).statusCode).toBe(503);
    expect((errorEvent.error as ProviderError).retryable).toBe(true);
  });

  it('legacy stream() still yields text and throws provider errors', async () => {
    mocks.streamText.mockReturnValue(
      streamResult([
        { type: 'text-delta', text: 'he' },
        { type: 'text-delta', text: 'llo' },
        { type: 'finish', finishReason: 'stop', totalUsage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } },
      ]),
    );
    const p = createProvider({ provider: 'anthropic', modelId: 'claude-3-5-sonnet-20241022', apiKey: 'k' });

    const chunks: string[] = [];
    for await (const chunk of p.stream!({ messages: [{ role: 'user', content: 'hi' }] })) {
      chunks.push(chunk);
    }
    expect(chunks.join('')).toBe('hello');
  });
});

describe('generate with tools and abort', () => {
  it('passes tools/toolChoice/abortSignal through and maps toolCalls back', async () => {
    mocks.generateText.mockResolvedValue({
      text: '',
      toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'x.ts' } }],
      finishReason: 'tool-calls',
      usage: { inputTokens: 4, outputTokens: 2, totalTokens: 6 },
    });
    const controller = new AbortController();
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' });

    const result = await p.generate({
      messages: [{ role: 'user', content: 'read it' }],
      tools: [
        {
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
        },
      ],
      toolChoice: { type: 'tool', toolName: 'read_file' },
      abortSignal: controller.signal,
    });

    expect(result.toolCalls).toEqual([{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'x.ts' } }]);
    expect(result.finishReason).toBe('tool-calls');
    const call = mocks.generateText.mock.calls[0][0];
    expect(call.abortSignal).toBe(controller.signal);
    expect(call.toolChoice).toEqual({ type: 'tool', toolName: 'read_file' });
    expect(Object.keys(call.tools)).toEqual(['read_file']);
    expect(call.tools.read_file.description).toBe('Read a file');
  });

  it('converts assistant toolCalls and tool results to canonical parts', async () => {
    mocks.generateText.mockResolvedValue({
      text: 'ok',
      toolCalls: [],
      finishReason: 'stop',
      usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
    });
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' });

    await p.generate({
      messages: [
        { role: 'user', content: 'read x' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ toolCallId: 'c1', toolName: 'read_file', input: { path: 'x.ts' } }],
        },
        { role: 'tool', content: 'file body', toolCallId: 'c1', toolName: 'read_file' },
      ],
    });

    const messages = mocks.generateText.mock.calls[0][0].messages;
    expect(messages[1].content).toEqual([
      { type: 'tool-call', toolCallId: 'c1', toolName: 'read_file', input: { path: 'x.ts' } },
    ]);
    expect(messages[2]).toEqual({
      role: 'tool',
      content: [
        { type: 'tool-result', toolCallId: 'c1', toolName: 'read_file', output: { type: 'text', value: 'file body' } },
      ],
    });
  });

  it('passes AbortError through unwrapped', async () => {
    mocks.generateText.mockRejectedValue(new DOMException('aborted', 'AbortError'));
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' });
    await expect(p.generate({ messages: [{ role: 'user', content: 'hi' }] })).rejects.toMatchObject({
      name: 'AbortError',
    });
  });

  it('wraps 429s as retryable ProviderError with retry-after', async () => {
    mocks.generateText.mockRejectedValue(
      Object.assign(new Error('slow down'), {
        statusCode: 429,
        responseHeaders: { 'retry-after': '7' },
      }),
    );
    const p = createProvider({ provider: 'groq', modelId: 'mixtral-8x7b-32768', apiKey: 'k' });
    const error = await p.generate({ messages: [{ role: 'user', content: 'hi' }] }).catch((e) => e);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error.statusCode).toBe(429);
    expect(error.retryable).toBe(true);
    expect(error.retryAfterMs).toBe(7000);
    expect(error.message).toContain('Groq API error 429');
  });
});

describe('generateObject', () => {
  it('returns schema-validated object with usage', async () => {
    mocks.generateObject.mockResolvedValue({
      object: { steps: [1, 2] },
      usage: { inputTokens: 9, outputTokens: 4, totalTokens: 13 },
    });
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o-mini', apiKey: 'k' });
    const schema = {
      type: 'object',
      properties: { steps: { type: 'array', items: { type: 'number' } } },
      required: ['steps'],
    };

    const result = await p.generateObject!({
      messages: [{ role: 'user', content: 'plan it' }],
      schema,
      schemaName: 'build-plan',
    });

    expect(result.object).toEqual({ steps: [1, 2] });
    expect(result.usage).toEqual({ promptTokens: 9, completionTokens: 4, totalTokens: 13 });
    const call = mocks.generateObject.mock.calls[0][0];
    expect(call.schema).toBe(schema);
    expect(call.schemaName).toBe('build-plan');
  });
});

describe('ProviderError helpers', () => {
  it('classifies retryable statuses', () => {
    expect(ProviderError.isRetryableStatus(429)).toBe(true);
    expect(ProviderError.isRetryableStatus(503)).toBe(true);
    expect(ProviderError.isRetryableStatus(401)).toBe(false);
    expect(ProviderError.isRetryableStatus(undefined, 'fetch failed')).toBe(true);
  });
});

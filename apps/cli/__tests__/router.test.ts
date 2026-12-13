import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  models: [] as Array<import('../src/llm/auto-detect').DetectedModel>,
  behaviors: new Map<string, (req: any) => Promise<unknown>>(),
  attempts: [] as string[],
  captured: new Map<string, unknown>(),
}));

vi.mock('../src/llm/providers/index', () => ({
  createProvider: (config: { modelId: string }) => ({
    name: config.modelId,
    generate: async (req: unknown) => {
      mockState.attempts.push(config.modelId);
      mockState.captured.set(config.modelId, req);
      const behavior = mockState.behaviors.get(config.modelId);
      if (!behavior) throw new Error(`no behavior for ${config.modelId}`);
      return behavior(req);
    },
  }),
}));

vi.mock('../src/llm/auto-detect', () => ({
  detectAvailableModels: async () => mockState.models,
  rankModelsByUseCase: (models: unknown[]) => [...models],
}));

import { LLMRouter, orderCandidates } from '../src/llm/router';
import { ProviderError } from '../src/llm/providers/errors';
import type { DetectedModel } from '../src/llm/auto-detect';

const MODELS: DetectedModel[] = [
  { provider: 'anthropic', modelId: 'claude-3-5-sonnet-20241022', displayName: 'Claude', contextWindow: 200000 },
  { provider: 'openai', modelId: 'gpt-4o', displayName: 'GPT-4o', contextWindow: 128000 },
  { provider: 'deepseek', modelId: 'deepseek-chat', displayName: 'DeepSeek', contextWindow: 131072 },
  { provider: 'ollama', modelId: 'neural-chat', displayName: 'Ollama', contextWindow: 4096 },
] as DetectedModel[];

beforeEach(() => {
  mockState.models = MODELS;
  mockState.behaviors = new Map();
  mockState.attempts = [];
  mockState.captured = new Map();
});

describe('orderCandidates', () => {
  it('puts strategy preferredModels first, then the rest in rank order', () => {
    const ordered = orderCandidates(MODELS, 'code-generation');
    expect(ordered.map((m) => m.modelId)).toEqual([
      'gpt-4o',
      'claude-3-5-sonnet-20241022',
      'deepseek-chat',
      'neural-chat',
    ]);
  });

  it('parses provider:modelId preferred entries', () => {
    const ordered = orderCandidates(MODELS, 'quick');
    expect(ordered[0].modelId).toBe('neural-chat');
  });
});

describe('callWithFallback', () => {
  it('preserves structured messages and returns usage', async () => {
    mockState.behaviors.set('gpt-4o', async () => ({
      content: 'ok',
      usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
    }));
    const router = new LLMRouter();
    const messages = [
      { role: 'system' as const, content: 'sys' },
      { role: 'user' as const, content: 'hi' },
      { role: 'tool' as const, content: 'result body', toolCallId: 'c1', toolName: 'read_file' },
    ];

    const result = await router.callWithFallback(messages, 'code-generation');

    expect(result.response).toBe('ok');
    expect(result.usage).toEqual({ promptTokens: 3, completionTokens: 2, totalTokens: 5 });
    expect((mockState.captured.get('gpt-4o') as { messages: unknown[] }).messages).toEqual(messages);
  });

  it('falls through to the next model on retryable failure', async () => {
    mockState.behaviors.set('gpt-4o', async () => {
      throw new ProviderError('OpenAI API error 503: down', { statusCode: 503 });
    });
    mockState.behaviors.set('claude-3-5-sonnet-20241022', async () => ({ content: 'from claude' }));
    const router = new LLMRouter();

    const result = await router.callWithFallback('hello', 'code-generation');
    expect(result.response).toBe('from claude');
    expect(mockState.attempts).toEqual(['gpt-4o', 'claude-3-5-sonnet-20241022']);
  });

  it('short-circuits on auth errors instead of trying every model', async () => {
    mockState.behaviors.set('gpt-4o', async () => {
      throw new ProviderError('OpenAI API error 401: bad key', { statusCode: 401 });
    });
    mockState.behaviors.set('claude-3-5-sonnet-20241022', async () => ({ content: 'unreached' }));
    const router = new LLMRouter();

    await expect(router.callWithFallback('hello', 'code-generation')).rejects.toMatchObject({ statusCode: 401 });
    expect(mockState.attempts).toEqual(['gpt-4o']);
  });

  it('aborts promptly when the parent signal fires', async () => {
    mockState.behaviors.set(
      'gpt-4o',
      (req: { abortSignal?: AbortSignal }) =>
        new Promise((_, reject) => {
          req.abortSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
            once: true,
          });
        }),
    );
    const router = new LLMRouter();
    const controller = new AbortController();

    const pending = router.callWithFallback('hello', 'code-generation', undefined, { abortSignal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(mockState.attempts).toEqual(['gpt-4o']);
  });

  it('still accepts the legacy string-prompt form', async () => {
    mockState.behaviors.set('neural-chat', async () => ({ content: 'local ok' }));
    const router = new LLMRouter();

    const result = await router.callWithFallback('hello', 'quick', 'be terse');
    expect(result.response).toBe('local ok');
    const req = mockState.captured.get('neural-chat') as { messages: Array<{ role: string; content: string }> };
    expect(req.messages).toEqual([
      { role: 'system', content: 'be terse' },
      { role: 'user', content: 'hello' },
    ]);
  });
});

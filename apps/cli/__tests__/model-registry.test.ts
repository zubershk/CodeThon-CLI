import { describe, expect, it } from 'vitest';
import {
  MODEL_REGISTRY,
  getDefaultModelId,
  getModelInfo,
  modelSupportsImages,
  supportsNativeTools,
} from '../src/llm/model-registry';
import { createProvider } from '../src/llm/providers/index';
import { rankModelsByUseCase, type DetectedModel } from '../src/llm/auto-detect';
import { AVAILABLE_MODELS } from '../src/vendor/shared-types/index';

describe('MODEL_REGISTRY', () => {
  it('has no duplicate provider+model entries', () => {
    const keys = MODEL_REGISTRY.map((m) => `${m.provider}:${m.modelId}`);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('gives every entry a context window and capability flags', () => {
    for (const m of MODEL_REGISTRY) {
      expect(m.contextWindow, m.modelId).toBeGreaterThan(0);
      expect(m.maxOutputTokens, m.modelId).toBeGreaterThan(0);
      expect(typeof m.supportsTools, m.modelId).toBe('boolean');
    }
  });

  it('resolves per-provider defaults from recommended entries', () => {
    expect(getDefaultModelId('openai')).toBe('gpt-4o');
    expect(getDefaultModelId('anthropic')).toBe('claude-sonnet-4-20250514');
    expect(getDefaultModelId('groq')).toBe('llama-3.3-70b-versatile');
    expect(getDefaultModelId('deepseek')).toBe('deepseek-chat');
    expect(getDefaultModelId('nvidia')).toBe('deepseek-ai/deepseek-v4-flash');
    expect(getDefaultModelId('ollama')).toBe('llama3.2');
  });

  it('carries the reconciled pricing/context values (divergent catalogs unified)', () => {
    expect(getModelInfo('deepseek', 'deepseek-chat')?.contextWindow).toBe(131072);
    expect(getModelInfo('deepseek', 'deepseek-chat')?.pricing).toEqual({ input: 0.14, output: 0.28 });
    expect(getModelInfo('openai', 'gpt-4o')?.pricing).toEqual({ input: 2.5, output: 10 });
    expect(getModelInfo('openai', 'no-such-model')).toBeUndefined();
  });

  it('reports native tool support per model', () => {
    expect(supportsNativeTools('openai', 'gpt-4o')).toBe(true);
    expect(supportsNativeTools('groq', 'gemma2-9b-it')).toBe(false);
    expect(supportsNativeTools('ollama', 'codellama')).toBe(false);
    expect(supportsNativeTools('ollama', 'some-unlisted-local-model')).toBe(false);
  });

  it('derived AVAILABLE_MODELS (shared-types) mirrors the registry', () => {
    expect(AVAILABLE_MODELS).toHaveLength(MODEL_REGISTRY.length);
    const gpt4o = AVAILABLE_MODELS.find((m) => m.id === 'gpt-4o');
    expect(gpt4o?.pricing).toBe('$2.5/$10');
    expect(AVAILABLE_MODELS.find((m) => m.id === 'deepseek-ai/deepseek-v4-flash')?.pricing).toBe('Free');
  });
});

describe('image capability resolution (#168)', () => {
  it('flags known vision families, everything else false', () => {
    expect(modelSupportsImages('openai', 'gpt-4o-mini')).toBe(true);
    expect(modelSupportsImages('openai', 'gpt-4o#high')).toBe(true);
    expect(modelSupportsImages('anthropic', 'claude-3-5-sonnet-20241022')).toBe(true);
    expect(modelSupportsImages('groq', 'llama-3.3-70b-versatile')).toBe(false);
    expect(modelSupportsImages('groq', 'gemma2-9b-it')).toBe(false);
    expect(modelSupportsImages('openai', 'some-custom-model')).toBe(false);
    expect(getModelInfo('openai', 'gpt-4o')?.supportsImages).toBe(true);
  });

  it('env override wins both ways', () => {
    expect(modelSupportsImages('groq', 'llama-3.3-70b-versatile', { CODETHON_MODEL_SUPPORTS_IMAGES: '1' })).toBe(true);
    expect(modelSupportsImages('openai', 'gpt-4o', { CODETHON_MODEL_SUPPORTS_IMAGES: '0' })).toBe(false);
  });
});

describe('AiSdkProvider registry integration', () => {
  it('exposes supportsTools from the registry for the resolved model', () => {
    expect(createProvider({ provider: 'openai', modelId: 'gpt-4o', apiKey: 'k' }).supportsTools).toBe(true);
    expect(createProvider({ provider: 'groq', modelId: 'gemma2-9b-it', apiKey: 'k' }).supportsTools).toBe(false);
    expect(createProvider({ provider: 'ollama', modelId: 'some-unlisted-local-model' }).supportsTools).toBe(false);
  });

  it('prices from the registry', () => {
    const p = createProvider({ provider: 'openai', modelId: 'gpt-4o', apiKey: 'k' });
    expect(p.getCost(1_000_000, 1_000_000)).toBeCloseTo(12.5);
  });
});

describe('rankModelsByUseCase', () => {
  it('does not rank NVIDIA at priority 0', () => {
    const models: DetectedModel[] = [
      { provider: 'local-server', modelId: 'local-model', displayName: 'Local', contextWindow: 8192 },
      { provider: 'nvidia', modelId: 'deepseek-ai/deepseek-v4-flash', displayName: 'NVIDIA', contextWindow: 131072 },
    ] as DetectedModel[];
    const ranked = rankModelsByUseCase(models, 'code-generation');
    expect(ranked[0].provider).toBe('nvidia');
  });
});

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FALLBACK_PRICING, getModelInfo, resolveModelInfo, supportsNativeTools } from '../src/llm/model-registry';
import { AiSdkProvider, providerBaseUrl } from '../src/llm/providers/ai-sdk';
import { getLLMConfig, setLLMConfig } from '../src/utils/config';
import type { ProviderType } from '../src/llm/providers/index';

describe('resolveModelInfo fallback (#121)', () => {
  it('exact registry hits win over fallback rules', () => {
    const info = resolveModelInfo('openai', 'gpt-4o-mini');
    expect(info.contextWindow).toBe(128000);
    expect(info.pricing).toEqual({ input: 0.15, output: 0.6 });
    expect(info.supportsTools).toBe(true);
  });

  it('getModelInfo stays exact-match (ContextManager miss contract)', () => {
    expect(getModelInfo('openai', 'gpt-unknown-9000')).toBeUndefined();
  });

  it('unknown hosted models assume tool support + fallback pricing', () => {
    const info = resolveModelInfo('openai', 'gpt-unknown-9000', {});
    expect(info.supportsTools).toBe(true);
    expect(info.supportsStructuredOutputs).toBe(false);
    expect(info.pricing).toEqual(FALLBACK_PRICING.openai);
    expect(info.contextWindow).toBe(128000);
    expect(supportsNativeTools('deepseek', 'deepseek-unknown')).toBe(true);
  });

  it('unknown local models conservatively assume no native tools', () => {
    expect(resolveModelInfo('ollama', 'some-local-model', {}).supportsTools).toBe(false);
    expect(resolveModelInfo('local-server', 'my-server-model', {}).contextWindow).toBe(8192);
  });

  it('env overrides: CODETHON_CONTEXT_WINDOW and CODETHON_MODEL_SUPPORTS_TOOLS', () => {
    const env = { CODETHON_CONTEXT_WINDOW: '65536', CODETHON_MODEL_SUPPORTS_TOOLS: '1' };
    const ollamaInfo = resolveModelInfo('ollama', 'custom', env);
    expect(ollamaInfo.contextWindow).toBe(65536);
    expect(ollamaInfo.supportsTools).toBe(true);

    const off = resolveModelInfo('openai', 'custom', { CODETHON_MODEL_SUPPORTS_TOOLS: '0' });
    expect(off.supportsTools).toBe(false);
  });

  it('FALLBACK_PRICING covers every provider', () => {
    const providers: ProviderType[] = [
      'openai',
      'anthropic',
      'groq',
      'deepseek',
      'together',
      'ollama',
      'local-server',
      'nvidia',
    ];
    for (const p of providers) expect(FALLBACK_PRICING[p]).toBeDefined();
  });

  it('AiSdkProvider uses fallback capabilities for custom models', () => {
    const hosted = new AiSdkProvider({ provider: 'openai', modelId: 'gpt-unknown-9000', apiKey: 'test' });
    expect(hosted.supportsTools).toBe(true);
    const local = new AiSdkProvider({ provider: 'ollama', modelId: 'custom-local', apiKey: 'test' });
    expect(local.supportsTools).toBe(false);
    // Fallback pricing: 1M in / 1M out at openai fallback rates = $9.
    expect(hosted.getCost(1_000_000, 1_000_000)).toBeCloseTo(9);
  });
});

describe('providerBaseUrl (#121)', () => {
  it('custom baseURL wins for every OpenAI-compatible branch (incl. formerly-hardcoded Groq/Together)', () => {
    const config = { provider: 'groq' as const, modelId: 'm', baseURL: 'https://proxy.example/v1' };
    for (const p of ['openai', 'groq', 'deepseek', 'together', 'nvidia'] as const) {
      expect(providerBaseUrl(p, config)).toBe('https://proxy.example/v1');
    }
  });

  it('provider defaults apply when unset', () => {
    const config = { provider: 'groq' as const, modelId: 'm' };
    expect(providerBaseUrl('groq', config)).toBe('https://api.groq.com/openai/v1');
    expect(providerBaseUrl('together', config)).toBe('https://api.together.xyz/v1');
    expect(providerBaseUrl('openai', config)).toBe('https://api.openai.com/v1');
  });

  it('ollama normalization: scheme + /v1 suffix, custom host honored', () => {
    expect(providerBaseUrl('ollama', { provider: 'ollama', modelId: 'm' })).toBe('http://localhost:11434/v1');
    expect(providerBaseUrl('ollama', { provider: 'ollama', modelId: 'm', baseURL: 'myhost:9999' })).toBe(
      'http://myhost:9999/v1',
    );
    expect(providerBaseUrl('ollama', { provider: 'ollama', modelId: 'm', baseURL: 'https://ollama.example/v1/' })).toBe(
      'https://ollama.example/v1',
    );
  });
});

describe('LLMConfig baseURL persistence + env precedence (#121)', () => {
  const ENV_KEYS = ['OPENAI_BASE_URL', 'CODETHON_BASE_URL', 'GROQ_BASE_URL'];
  const savedEnv = new Map<string, string | undefined>();
  let savedConfig: ReturnType<typeof getLLMConfig>;

  beforeEach(() => {
    savedConfig = getLLMConfig();
    for (const k of ENV_KEYS) {
      savedEnv.set(k, process.env[k]);
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of savedEnv) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    savedEnv.clear();
    const { apiKey: _ignored, ...rest } = savedConfig;
    setLLMConfig(rest);
  });

  it('stored baseURL round-trips through user config', () => {
    setLLMConfig({ provider: 'openai', model: 'gpt-4o-mini', baseURL: 'https://proxy.example/v1' });
    expect(getLLMConfig().baseURL).toBe('https://proxy.example/v1');
  });

  it('CODETHON_BASE_URL wins over stored config', () => {
    setLLMConfig({ provider: 'openai', model: 'gpt-4o-mini', baseURL: 'https://stored.example/v1' });
    process.env.CODETHON_BASE_URL = 'https://generic-env.example/v1';
    expect(getLLMConfig().baseURL).toBe('https://generic-env.example/v1');
  });

  it('per-provider env wins over CODETHON_BASE_URL', () => {
    setLLMConfig({ provider: 'openai', model: 'gpt-4o-mini', baseURL: 'https://stored.example/v1' });
    process.env.CODETHON_BASE_URL = 'https://generic-env.example/v1';
    process.env.OPENAI_BASE_URL = 'https://openai-env.example/v1';
    expect(getLLMConfig().baseURL).toBe('https://openai-env.example/v1');
  });
});

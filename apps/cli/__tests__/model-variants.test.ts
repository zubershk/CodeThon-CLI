import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  validateOk: true,
}));

vi.mock('../src/utils/config', async (importOriginal: any) => {
  const actual = await importOriginal();
  return {
    ...actual,
    getLLMConfig: () => actual.getLLMConfig(),
    validateProviderConfig: () =>
      mockState.validateOk ? { ok: true as const } : { ok: false as const, message: 'no key' },
  };
});

import { getModelInfo, splitModelVariant, validateModelVariant } from '../src/llm/model-registry';
import { AiSdkProvider, mergedProviderOptions, variantProviderOptions } from '../src/llm/providers/ai-sdk';
import { getLLMConfig, setLLMConfig } from '../src/utils/config';
import { AcpServer } from '../src/acp/acp-server';

const tempDirs: string[] = [];

beforeEach(() => {
  mockState.validateOk = true;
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

describe('splitModelVariant + validateModelVariant (#165)', () => {
  it('splits the #variant suffix (model ids may contain slashes)', () => {
    expect(splitModelVariant('gpt-4o')).toEqual({ modelId: 'gpt-4o' });
    expect(splitModelVariant('gpt-4o#high')).toEqual({ modelId: 'gpt-4o', variant: 'high' });
    expect(splitModelVariant('deepseek-ai/deepseek-v4-flash#low')).toEqual({
      modelId: 'deepseek-ai/deepseek-v4-flash',
      variant: 'low',
    });
    expect(splitModelVariant('#high')).toEqual({ modelId: '#high' });
    expect(splitModelVariant('gpt-4o#')).toEqual({ modelId: 'gpt-4o#' });
  });

  it('registry declares variants only where supported', () => {
    expect(getModelInfo('openai', 'gpt-4o')?.variants).toEqual(['low', 'medium', 'high']);
    expect(getModelInfo('anthropic', 'claude-sonnet-4-20250514')?.variants).toBeUndefined();
  });

  it('validation: declared ok, undeclared errors with available list, unknown models pass', () => {
    expect(validateModelVariant('openai', 'gpt-4o', 'high')).toBeNull();
    expect(validateModelVariant('openai', 'gpt-4o', 'turbo')).toContain('Available: low, medium, high');
    expect(validateModelVariant('anthropic', 'claude-sonnet-4-20250514', 'high')).toContain('(none declared)');
    expect(validateModelVariant('ollama', 'some-custom-model', 'high')).toBeNull();
    expect(validateModelVariant('openai', 'gpt-4o', undefined)).toBeNull();
  });
});

describe('AiSdkProvider variant handling (#165)', () => {
  it('suffix variant is split, validated, and priced by the clean model id', () => {
    const provider = new AiSdkProvider({ provider: 'openai', modelId: 'gpt-4o#high', apiKey: 'test' });
    expect(provider.variant).toBe('high');
    expect(provider.variantApplied).toBe(true);
    expect(provider.getCost(1_000_000, 1_000_000)).toBeCloseTo(12.5);
  });

  it('explicit config.variant wins over the suffix', () => {
    const provider = new AiSdkProvider({
      provider: 'openai',
      modelId: 'gpt-4o#low',
      variant: 'medium',
      apiKey: 'test',
    });
    expect(provider.variant).toBe('medium');
  });

  it('unknown variant for a known model throws with the available list', () => {
    expect(() => new AiSdkProvider({ provider: 'openai', modelId: 'gpt-4o#turbo', apiKey: 'test' })).toThrow(
      'Unknown variant "turbo"',
    );
    expect(
      () => new AiSdkProvider({ provider: 'anthropic', modelId: 'claude-sonnet-4-20250514#high', apiKey: 'test' }),
    ).toThrow('(none declared)');
  });

  it('variantProviderOptions maps only supported providers', () => {
    expect(variantProviderOptions('openai', 'high')).toEqual({ openai: { reasoningEffort: 'high' } });
    expect(variantProviderOptions('nvidia', 'high')).toEqual({ nvidia: { reasoningEffort: 'high' } });
    expect(variantProviderOptions('nvidia', undefined)).toBeUndefined();
    expect(variantProviderOptions('anthropic', 'high')).toBeUndefined();
    expect(variantProviderOptions('openai', undefined)).toBeUndefined();
    const anthropic = new AiSdkProvider({ provider: 'ollama', modelId: 'custom-local#high', apiKey: 'test' });
    expect(anthropic.variant).toBe('high');
    expect(anthropic.variantApplied).toBe(false);
  });

  it('nvidia nemotron variant is applied (not silently ignored)', () => {
    const nvidia = new AiSdkProvider({
      provider: 'nvidia',
      modelId: 'nemotron-3-ultra-550b-a55b#high',
      apiKey: 'test',
    });
    expect(nvidia.variant).toBe('high');
    expect(nvidia.variantApplied).toBe(true);
  });

  it('nvidia provider options include required chat_template_kwargs only for nemotron ids', () => {
    const chatTemplateKwargs = { enable_thinking: true, force_nonempty_content: true };
    // Nemotron ids receive the special template kwargs (case-insensitive).
    expect(mergedProviderOptions('nvidia', false, 'high', 'nemotron-3-ultra-550b-a55b')).toEqual({
      nvidia: { reasoningEffort: 'high', chat_template_kwargs: chatTemplateKwargs },
    });
    expect(mergedProviderOptions('nvidia', false, undefined, 'nvidia/Nemotron-Nano-9B-v2')).toEqual({
      nvidia: { chat_template_kwargs: chatTemplateKwargs },
    });
    expect(mergedProviderOptions('nvidia', false, 'none', 'nemotron-3-ultra-550b-a55b')).toEqual({
      nvidia: { reasoningEffort: 'none', chat_template_kwargs: chatTemplateKwargs },
    });
    // Non-nemotron NVIDIA models (e.g. the default glm flash) must NOT get
    // the Nemotron-only kwargs; variant options still apply.
    expect(mergedProviderOptions('nvidia', false, 'high', 'z-ai/glm-5.3-flash')).toEqual({
      nvidia: { reasoningEffort: 'high' },
    });
    expect(mergedProviderOptions('nvidia', false, undefined, 'z-ai/glm-5.3-flash')).toBeUndefined();
    expect(mergedProviderOptions('nvidia', false, undefined, undefined)).toBeUndefined();
    expect(mergedProviderOptions('openai', false, 'high', 'gpt-4o')).toEqual({
      openai: { reasoningEffort: 'high' },
    });
    expect(mergedProviderOptions('openai', false, undefined, 'gpt-4o')).toBeUndefined();
    expect(mergedProviderOptions('ollama', false, undefined, 'llama3.2')).toBeUndefined();
  });

  it('CODETHON_NVIDIA_FORCE_CHAT_TEMPLATE_KWARGS=1 restores kwargs for any nvidia model', () => {
    const saved = process.env.CODETHON_NVIDIA_FORCE_CHAT_TEMPLATE_KWARGS;
    process.env.CODETHON_NVIDIA_FORCE_CHAT_TEMPLATE_KWARGS = '1';
    try {
      expect(mergedProviderOptions('nvidia', false, undefined, 'z-ai/glm-5.3-flash')).toEqual({
        nvidia: { chat_template_kwargs: { enable_thinking: true, force_nonempty_content: true } },
      });
    } finally {
      if (saved === undefined) delete process.env.CODETHON_NVIDIA_FORCE_CHAT_TEMPLATE_KWARGS;
      else process.env.CODETHON_NVIDIA_FORCE_CHAT_TEMPLATE_KWARGS = saved;
    }
  });

  it('nemotron-3-ultra-550b-a55b registry declares NVIDIA reasoning variants and limits', () => {
    const info = getModelInfo('nvidia', 'nemotron-3-ultra-550b-a55b');
    expect(info?.variants).toEqual(['none', 'medium', 'high']);
    expect(info?.maxOutputTokens).toBe(32768);
    expect(info?.contextWindow).toBe(1000000);
    expect(validateModelVariant('nvidia', 'nemotron-3-ultra-550b-a55b', 'low')).toContain(
      'Available: none, medium, high',
    );
  });
});

describe('getLLMConfig variant parsing (#165)', () => {
  it('stored model#variant splits into model + variant; explicit variant preserved', () => {
    const saved = getLLMConfig();
    const savedEnv: Record<string, string | undefined> = {
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL,
      CODETHON_BASE_URL: process.env.CODETHON_BASE_URL,
    };
    delete process.env.OPENAI_BASE_URL;
    delete process.env.CODETHON_BASE_URL;
    try {
      setLLMConfig({ provider: 'openai', model: 'gpt-4o#high' });
      const withSuffix = getLLMConfig();
      expect(withSuffix.model).toBe('gpt-4o');
      expect(withSuffix.variant).toBe('high');

      setLLMConfig({ provider: 'openai', model: 'gpt-4o', variant: 'low' });
      const explicit = getLLMConfig();
      expect(explicit.model).toBe('gpt-4o');
      expect(explicit.variant).toBe('low');
    } finally {
      const { apiKey: _ignored, ...rest } = saved;
      setLLMConfig(rest);
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('ACP set_config_option variants (#165)', () => {
  it('accepts declared variants, rejects undeclared ones', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-variants-acp-'));
    tempDirs.push(cwd);
    const input = new PassThrough();
    const output = new PassThrough();
    const server = new AcpServer({ input, output, processCwd: cwd });
    const runPromise = server.run();
    const messages: any[] = [];
    let buffer = '';
    output.setEncoding('utf-8');
    output.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) messages.push(JSON.parse(line));
        idx = buffer.indexOf('\n');
      }
    });
    const send = (obj: unknown) => input.write(`${JSON.stringify(obj)}\n`);
    const waitFor = async (pred: (m: any) => boolean, label: string): Promise<any> => {
      const start = Date.now();
      for (;;) {
        const found = messages.find(pred);
        if (found) return found;
        if (Date.now() - start > 15_000) throw new Error(`timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
      await waitFor((m) => m.id === 1, 'initialize');
      send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd } });
      const created = await waitFor((m) => m.id === 2, 'session/new');
      const sessionId = created.result.sessionId as string;
      const modelOptions = created.result.configOptions[0].options as any[];
      expect(modelOptions.some((o) => o.value === 'openai/gpt-4o#high')).toBe(true);

      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/set_config_option',
        params: { sessionId, configId: 'model', value: 'openai/gpt-4o#high' },
      });
      const ok = await waitFor((m) => m.id === 3, 'set valid variant');
      expect(ok.error).toBeUndefined();
      expect(ok.result.configOptions[0].currentValue).toBe('openai/gpt-4o#high');

      send({
        jsonrpc: '2.0',
        id: 4,
        method: 'session/set_config_option',
        params: { sessionId, configId: 'model', value: 'openai/gpt-4o#turbo' },
      });
      const bad = await waitFor((m) => m.id === 4, 'set invalid variant');
      expect(bad.error.code).toBe(-32602);
      expect(bad.error.message).toContain('Unknown variant');
    } finally {
      input.end();
      await Promise.race([runPromise, new Promise((r) => setTimeout(r, 3000))]);
    }
  }, 60_000);
});

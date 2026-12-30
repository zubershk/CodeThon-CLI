import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  providerConfigs: [] as Array<{ maxTokens?: number }>,
  configuredMaxTokens: 4096,
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'nvidia' as const,
      apiKey: 'test-key',
      model: 'z-ai/glm-5.3-flash',
      temperature: 0.3,
      maxTokens: mockState.configuredMaxTokens,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: (config: { maxTokens?: number }) => {
    mockState.providerConfigs.push(config);
    return {
      name: 'nvidia',
      supportsTools: true,
      streamEvents: async function* () {},
      generate: async () => ({ content: '' }),
    };
  },
  LLMRouter: class {},
  CostTracker: class {},
}));

import { JobLoop } from '../src/cil/job-loop';

let testDir: string;

beforeAll(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-override-max-tokens-'));
});

afterAll(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

beforeEach(() => {
  mockState.providerConfigs = [];
  mockState.configuredMaxTokens = 4096;
});

describe('JobLoop max output tokens with modelOverride', () => {
  it('uses the overridden model registry maxOutputTokens at both provider creation sites', () => {
    const options = {
      modelOverride: { provider: 'nvidia', modelId: 'nemotron-3-ultra-550b-a55b#high' },
    };
    new JobLoop(testDir, 5, false, false, false, {}, options);
    const lazyLoop = new JobLoop(testDir, 5, false, false, true, {}, options);
    (lazyLoop as unknown as { ensureProvider(): unknown }).ensureProvider();

    expect(mockState.providerConfigs).toHaveLength(2);
    for (const config of mockState.providerConfigs) {
      expect(config.maxTokens).toBe(32768);
    }
  });

  it('keeps configured maxTokens when there is no modelOverride', () => {
    new JobLoop(testDir, 5, false, false, false, {}, {});
    expect(mockState.providerConfigs[0].maxTokens).toBe(4096);
  });

  it('honors an explicitly larger configured maxTokens', () => {
    mockState.configuredMaxTokens = 65536;
    new JobLoop(
      testDir,
      5,
      false,
      false,
      false,
      {},
      {
        modelOverride: { provider: 'nvidia', modelId: 'nemotron-3-ultra-550b-a55b#high' },
      },
    );
    expect(mockState.providerConfigs[0].maxTokens).toBe(65536);
  });
});

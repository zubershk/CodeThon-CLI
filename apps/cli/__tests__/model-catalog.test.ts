import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  catalogCachePath,
  findCatalogModel,
  loadCatalogModels,
  parseExternalCatalog,
  readCatalogCache,
  resetCatalogStateForTest,
  syncModelCatalog,
  writeCatalogCache,
  type CatalogCache,
  type CatalogFetchFn,
} from '../src/llm/model-catalog';
import { getDefaultModelId, getModelInfo, listModels, resolveModelInfo } from '../src/llm/model-registry';
import { listPickerModels } from '../src/commands/model';
import { PROVIDER_MODELS_TTL_MS, writeProviderModelsCache } from '../src/llm/provider-models';
import { checkConfig } from '../src/commands/doctor';
import { getLLMConfig, setLLMConfig } from '../src/utils/config';

const tempDirs: string[] = [];
let home = '';
let savedHome: string | undefined;

const MODELS_DEV_FIXTURE = {
  openai: {
    models: {
      'gpt-4o': {
        name: 'GPT-4o (catalog pricing should lose)',
        limit: { context: 999999, output: 9999 },
        cost: { input: 99, output: 99 },
        tool_call: true,
      },
      'gpt-catalog-only': {
        name: 'GPT Catalog Only',
        limit: { context: 64000, output: 4096 },
        cost: { input: 1, output: 2 },
        tool_call: false,
      },
    },
  },
  deepseek: {
    models: {
      'deepseek-new-model': { name: 'DeepSeek New' },
    },
  },
  somecloud: {
    models: {
      'cloud-1': { name: 'Cloud One', limit: { context: 1000 } },
    },
  },
};

function fetchReturning(
  status: number,
  body: string,
  headers: Record<string, string> = {},
): CatalogFetchFn & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (url: string) => {
    calls.push(url);
    return {
      status,
      headers: { get: (n: string) => headers[n.toLowerCase()] ?? null },
      text: async () => body,
    };
  }) as unknown as CatalogFetchFn & { calls: string[] };
  fn.calls = calls;
  return fn;
}

async function seedHome(): Promise<void> {
  const result = await syncModelCatalog({
    homeDir: home,
    fetchFn: fetchReturning(200, JSON.stringify(MODELS_DEV_FIXTURE), { etag: '"v1"' }),
    now: Date.parse('2026-12-16T00:00:00Z'),
    warn: () => undefined,
  });
  expect(result.ok).toBe(true);
  expect(result.models).toBe(3);
}

beforeEach(() => {
  savedHome = process.env.CODETHON_HOME;
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-catalog-'));
  tempDirs.push(home);
  process.env.CODETHON_HOME = home;
  resetCatalogStateForTest();
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = savedHome;
  resetCatalogStateForTest();
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('parseExternalCatalog (#166)', () => {
  it('parses models.dev shape defensively; unsupported providers skipped+counted', () => {
    const parsed = parseExternalCatalog(MODELS_DEV_FIXTURE);
    expect(parsed.models).toHaveLength(3);
    expect(parsed.skippedProviders).toBe(1);
    const only = parsed.models.find((m) => m.modelId === 'gpt-catalog-only');
    expect(only).toMatchObject({
      provider: 'openai',
      displayName: 'GPT Catalog Only',
      contextWindow: 64000,
      maxOutputTokens: 4096,
      pricing: { input: 1, output: 2 },
      supportsTools: false,
    });
    const degraded = parsed.models.find((m) => m.modelId === 'deepseek-new-model');
    expect(degraded?.contextWindow).toBeUndefined();
    expect(degraded?.pricing).toBeUndefined();
  });

  it('parses flat array shape and garbage payloads without throwing', () => {
    const parsed = parseExternalCatalog([
      { id: 'x-1', provider: 'groq', name: 'X1', contextWindow: 32000, pricing: { input: 0, output: 0 } },
      { provider: 'unknown-cloud', id: 'y' },
      'nonsense',
    ]);
    expect(parsed.models).toEqual([
      expect.objectContaining({ provider: 'groq', modelId: 'x-1', displayName: 'X1', contextWindow: 32000 }),
    ]);
    expect(parsed.skippedProviders).toBe(1);
    expect(parseExternalCatalog(42).models).toEqual([]);
    expect(parseExternalCatalog(null).models).toEqual([]);
  });
});

describe('syncModelCatalog (#166)', () => {
  it('writes versioned cache with etag; fresh cache skips fetch', async () => {
    const fetchFn = fetchReturning(200, JSON.stringify(MODELS_DEV_FIXTURE), { etag: '"v1"' });
    const first = await syncModelCatalog({
      homeDir: home,
      fetchFn,
      now: Date.parse('2026-12-16T00:00:00Z'),
      warn: () => undefined,
    });
    expect(first).toMatchObject({ ok: true, updated: true, models: 3, skippedProviders: 1 });
    const cache = readCatalogCache(home, () => undefined);
    expect(cache?.version).toBe(1);
    expect(cache?.etag).toBe('"v1"');

    const second = await syncModelCatalog({
      homeDir: home,
      fetchFn: fetchReturning(500, 'must not be called'),
      now: Date.parse('2026-12-16T01:00:00Z'),
      warn: () => undefined,
    });
    expect(second).toMatchObject({ ok: true, updated: false, skippedFresh: true, models: 3 });
  }, 20_000);

  it('304 refreshes fetchedAt and keeps models (If-None-Match sent)', async () => {
    await seedHome();
    let seenIfNoneMatch: string | undefined;
    const fn: CatalogFetchFn = async (_url, init) => {
      seenIfNoneMatch = init.headers['If-None-Match'];
      return { status: 304, headers: { get: () => null }, text: async () => '' };
    };
    const result = await syncModelCatalog({
      homeDir: home,
      fetchFn: fn,
      force: true,
      now: Date.parse('2026-12-17T00:00:00Z'),
      warn: () => undefined,
    });
    expect(seenIfNoneMatch).toBe('"v1"');
    expect(result).toMatchObject({ ok: true, updated: false, notModified: true, models: 3 });
    expect(readCatalogCache(home, () => undefined)?.fetchedAt).toBe('2026-12-17T00:00:00.000Z');
  }, 20_000);

  it('HTTP failure leaves stale cache untouched and still loadable', async () => {
    await seedHome();
    const result = await syncModelCatalog({
      homeDir: home,
      fetchFn: fetchReturning(500, 'boom'),
      force: true,
      warn: () => undefined,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('HTTP 500');
    expect(loadCatalogModels(home, () => undefined)).toHaveLength(3);
  }, 20_000);

  it('network throw is ok:false with error; no cache written', async () => {
    const result = await syncModelCatalog({
      homeDir: home,
      fetchFn: async () => {
        throw new Error('socket hangup');
      },
      warn: () => undefined,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('socket hangup');
    expect(fs.existsSync(catalogCachePath(home))).toBe(false);
  }, 20_000);

  it('corrupt and version-mismatched caches read as empty (warned once)', () => {
    const file = catalogCachePath(home);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    fs.writeFileSync(file, '{not json');
    expect(loadCatalogModels(home)).toEqual([]);
    expect(loadCatalogModels(home)).toEqual([]);
    expect(errSpy.mock.calls.flat().join(' ')).toContain('corrupt');

    resetCatalogStateForTest();
    fs.writeFileSync(file, JSON.stringify({ version: 99, fetchedAt: '', sourceUrl: '', models: [] }));
    expect(loadCatalogModels(home)).toEqual([]);
  });
});

describe('merged listing + resolution (#166)', () => {
  it('curated registry wins conflicts; catalog-only models listed with source', async () => {
    await seedHome();
    const openai = listModels('openai');
    const gpt4o = openai.filter((m) => m.modelId === 'gpt-4o');
    expect(gpt4o).toHaveLength(1);
    expect(gpt4o[0]).toMatchObject({ contextWindow: 128000, source: 'registry' });
    expect(gpt4o[0].pricing).toEqual({ input: 2.5, output: 10 });

    const only = openai.find((m) => m.modelId === 'gpt-catalog-only');
    expect(only).toMatchObject({ source: 'catalog', displayName: 'GPT Catalog Only' });

    const registryOnly = listModels('openai', { includeCatalog: false });
    expect(registryOnly.some((m) => m.modelId === 'gpt-catalog-only')).toBe(false);
  }, 20_000);

  it('defaults never change due to catalog sync', async () => {
    await seedHome();
    expect(getDefaultModelId('openai')).toBe('gpt-4o');
    expect(getDefaultModelId('anthropic')).toBe(
      getModelInfo('anthropic', 'claude-sonnet-4-20250514')
        ? 'claude-sonnet-4-20250514'
        : getDefaultModelId('anthropic'),
    );
  }, 20_000);

  it('resolveModelInfo fills catalog fields, env overrides win, unknown stays fallback', async () => {
    await seedHome();
    expect(findCatalogModel('openai', 'gpt-catalog-only')?.displayName).toBe('GPT Catalog Only');

    const resolved = resolveModelInfo('openai', 'gpt-catalog-only', {});
    expect(resolved).toMatchObject({
      source: 'catalog',
      contextWindow: 64000,
      maxOutputTokens: 4096,
      pricing: { input: 1, output: 2 },
      supportsTools: false,
      supportsStructuredOutputs: false,
    });

    const overridden = resolveModelInfo('openai', 'gpt-catalog-only', {
      CODETHON_CONTEXT_WINDOW: '555000',
      CODETHON_MODEL_SUPPORTS_TOOLS: '1',
    });
    expect(overridden.contextWindow).toBe(555000);
    expect(overridden.supportsTools).toBe(true);

    const degraded = resolveModelInfo('deepseek', 'deepseek-new-model', {});
    expect(degraded).toMatchObject({ source: 'catalog', contextWindow: 128000 });
    expect(degraded.pricing).toEqual({ input: 0.14, output: 0.28 });

    const unknown = resolveModelInfo('openai', 'no-such-model-xyz', {});
    expect(unknown.source).toBeUndefined();
    expect(unknown.contextWindow).toBe(128000);
  }, 20_000);

  it('getModelInfo stays exact-registry (ContextManager miss contract preserved)', async () => {
    await seedHome();
    expect(getModelInfo('openai', 'gpt-catalog-only')).toBeUndefined();
    expect(getModelInfo('openai', 'gpt-4o')?.contextWindow).toBe(128000);
  }, 20_000);

  it('picker models merge catalog-only entries with catalog pricing', async () => {
    await seedHome();
    const picker = listPickerModels();
    const only = picker.find((m) => m.provider === 'openai' && m.id === 'gpt-catalog-only');
    expect(only).toMatchObject({ source: 'catalog', pricing: '$1/$2', contextWindow: 64000 });
    expect(picker.filter((m) => m.id === 'gpt-4o')).toHaveLength(1);
    expect(picker.find((m) => m.id === 'gpt-4o')?.source).toBe('registry');
  }, 20_000);

  it('a fresh live cache filters registry models and adds served ones (#298)', () => {
    writeProviderModelsCache(
      {
        version: 1,
        provider: 'openai',
        baseURL: '',
        fetchedAt: new Date().toISOString(),
        models: [
          { id: 'gpt-4o', name: 'GPT-4o' },
          { id: 'gpt-6-new', name: 'GPT 6 New' },
        ],
      },
      home,
    );
    const picker = listPickerModels();
    expect(picker.find((m) => m.provider === 'openai' && m.id === 'gpt-4o')).toBeDefined();
    expect(picker.find((m) => m.provider === 'openai' && m.id === 'gpt-4.1')).toBeUndefined();
    expect(picker.find((m) => m.id === 'gpt-6-new')?.source).toBe('live');
  });

  it('an expired live cache is not authoritative (#298)', () => {
    writeProviderModelsCache(
      {
        version: 1,
        provider: 'openai',
        baseURL: '',
        fetchedAt: new Date(Date.now() - PROVIDER_MODELS_TTL_MS - 1000).toISOString(),
        models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
      },
      home,
    );
    const picker = listPickerModels();
    expect(picker.find((m) => m.provider === 'openai' && m.id === 'gpt-4.1')).toBeDefined();
    expect(picker.find((m) => m.id === 'gpt-6-new')).toBeUndefined();
  });

  it('the active provider cache must match the configured base URL (#298)', () => {
    const previous = getLLMConfig();
    try {
      setLLMConfig({ provider: 'openai' as never, model: 'gpt-4o', baseURL: 'https://a.example/v1' });
      writeProviderModelsCache(
        {
          version: 1,
          provider: 'openai',
          baseURL: 'https://b.example/v1',
          fetchedAt: new Date().toISOString(),
          models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
        },
        home,
      );
      expect(listPickerModels().find((m) => m.provider === 'openai' && m.id === 'gpt-4.1')).toBeDefined();

      writeProviderModelsCache(
        {
          version: 1,
          provider: 'openai',
          baseURL: 'https://a.example/v1',
          fetchedAt: new Date().toISOString(),
          models: [{ id: 'gpt-4o', name: 'GPT-4o' }],
        },
        home,
      );
      expect(listPickerModels().find((m) => m.provider === 'openai' && m.id === 'gpt-4.1')).toBeUndefined();
    } finally {
      setLLMConfig(previous);
    }
  });

  it('doctor annotates catalog-sourced active model', async () => {
    await seedHome();
    const previous = getLLMConfig();
    try {
      setLLMConfig({ provider: 'openai' as never, model: 'gpt-catalog-only' });
      expect(checkConfig().message).toContain('(catalog)');
      setLLMConfig({ provider: 'openai' as never, model: 'gpt-4o' });
      expect(checkConfig().message).not.toContain('(catalog)');
    } finally {
      setLLMConfig(previous);
    }
  }, 20_000);
});

describe('writeCatalogCache round-trip (#166)', () => {
  it('written cache loads back identically', () => {
    const cache: CatalogCache = {
      version: 1,
      fetchedAt: '2026-12-16T00:00:00.000Z',
      sourceUrl: 'https://example.test/models.json',
      models: [{ provider: 'groq', modelId: 'groq-x', displayName: 'Groq X' }],
    };
    writeCatalogCache(cache, home);
    expect(readCatalogCache(home, () => undefined)?.models).toEqual(cache.models);
    expect(loadCatalogModels(home, () => undefined)).toEqual(cache.models);
  });
});

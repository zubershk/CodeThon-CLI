import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  fetchProviderModels,
  filterChatModels,
  isChatModelId,
  parseModelsPayload,
  providerModelsCacheAgeMs,
  providerModelsCachePath,
  PROVIDER_MODELS_TTL_MS,
  readProviderModelsCache,
  refreshProviderModels,
  unservedModelNote,
  writeProviderModelsCache,
  type ModelsFetchFn,
  type ModelsFetchResponse,
  type ProviderModelsCache,
} from '../src/llm/provider-models';

function jsonResponse(body: unknown, status = 200): ModelsFetchResponse {
  return { status, headers: { get: () => null }, text: async () => JSON.stringify(body) };
}

function fetchQueue(
  ...responses: ModelsFetchResponse[]
): ModelsFetchFn & { calls: { url: string; headers: Record<string, string> }[] } {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fn = (async (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => {
    calls.push({ url, headers: init.headers });
    const res = responses.shift();
    if (!res) throw new Error('no more responses queued');
    return res;
  }) as ModelsFetchFn & { calls: typeof calls };
  fn.calls = calls;
  return fn;
}

const tempDirs: string[] = [];
function tempHome(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-pm-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('parseModelsPayload (#273)', () => {
  it('parses the OpenAI data shape', () => {
    expect(parseModelsPayload({ object: 'list', data: [{ id: 'gpt-4o' }, { id: 'o3', name: 'o3' }] })).toEqual([
      { id: 'gpt-4o', name: 'gpt-4o' },
      { id: 'o3', name: 'o3' },
    ]);
  });

  it('parses the Ollama models shape', () => {
    expect(parseModelsPayload({ models: [{ name: 'llama3.2:latest' }, { name: 'qwen2.5-coder' }] })).toEqual([
      { id: 'llama3.2:latest', name: 'llama3.2:latest' },
      { id: 'qwen2.5-coder', name: 'qwen2.5-coder' },
    ]);
  });

  it('parses anthropic entries with display_name', () => {
    expect(parseModelsPayload({ data: [{ id: 'claude-sonnet-4', display_name: 'Claude Sonnet 4' }] })).toEqual([
      { id: 'claude-sonnet-4', name: 'Claude Sonnet 4' },
    ]);
  });

  it('parses plain arrays, dedupes, skips junk', () => {
    expect(parseModelsPayload(['a', 'a', 42, null, { model: 'b' }, { id: '  ' }])).toEqual([
      { id: 'a', name: 'a' },
      { id: 'b', name: 'b' },
    ]);
  });

  it('never throws on malformed payloads', () => {
    expect(parseModelsPayload(undefined)).toEqual([]);
    expect(parseModelsPayload('nope')).toEqual([]);
    expect(parseModelsPayload({ data: 'nope' })).toEqual([]);
  });
});

describe('chat model filtering (#273)', () => {
  it('flags known non-chat families', () => {
    for (const id of [
      'text-embedding-3-large',
      'whisper-1',
      'tts-1',
      'dall-e-3',
      'omni-moderation-latest',
      'rerank-v3',
    ]) {
      expect(isChatModelId(id)).toBe(false);
    }
  });

  it('keeps normal chat models, including names containing partial words', () => {
    for (const id of [
      'gpt-4o',
      'deepseek-ai/deepseek-v4-flash',
      'meta/llama-3.1-70b-instruct',
      'nvidia/llama-3.3-nemotron-super-49b-v1',
    ]) {
      expect(isChatModelId(id)).toBe(true);
    }
  });

  it('filters unless includeAll', () => {
    const models = [
      { id: 'gpt-4o', name: 'gpt-4o' },
      { id: 'tts-1', name: 'tts-1' },
    ];
    expect(filterChatModels(models).map((m) => m.id)).toEqual(['gpt-4o']);
    expect(filterChatModels(models, true)).toHaveLength(2);
  });
});

describe('fetchProviderModels (#273)', () => {
  it('returns models on success and sends the key', async () => {
    const fetchFn = fetchQueue(jsonResponse({ data: [{ id: 'gpt-4o' }] }));
    const result = await fetchProviderModels({ provider: 'openai', apiKey: 'sk-test', fetchFn });
    expect(result.ok).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual(['gpt-4o']);
    expect(fetchFn.calls[0].url).toBe('https://api.openai.com/v1/models');
    expect(fetchFn.calls[0].headers.Authorization).toBe('Bearer sk-test');
  });

  it('honors a custom base URL', async () => {
    const fetchFn = fetchQueue(jsonResponse({ data: [] }));
    await fetchProviderModels({ provider: 'nvidia', apiKey: 'nvapi-x', baseURL: 'https://proxy.example/v1/', fetchFn });
    expect(fetchFn.calls[0].url).toBe('https://proxy.example/v1/models');
  });

  it('fails cleanly on 401', async () => {
    const fetchFn = fetchQueue(jsonResponse({ error: 'unauthorized' }, 401));
    const result = await fetchProviderModels({ provider: 'groq', apiKey: 'bad', fetchFn });
    expect(result.ok).toBe(false);
    expect(result.status).toBe(401);
    expect(result.models).toEqual([]);
  });

  it('follows anthropic pagination', async () => {
    const fetchFn = fetchQueue(
      jsonResponse({ data: [{ id: 'claude-a' }], has_more: true, last_id: 'claude-a' }),
      jsonResponse({ data: [{ id: 'claude-b' }], has_more: false }),
    );
    const result = await fetchProviderModels({ provider: 'anthropic', apiKey: 'k', fetchFn });
    expect(result.models.map((m) => m.id)).toEqual(['claude-a', 'claude-b']);
    expect(fetchFn.calls).toHaveLength(2);
    expect(fetchFn.calls[1].url).toBe('https://api.anthropic.com/v1/models?after_id=claude-a&limit=1000');
  });

  it('fails on invalid JSON', async () => {
    const fetchFn: ModelsFetchFn = async () => ({
      status: 200,
      headers: { get: () => null },
      text: async () => '<html>',
    });
    const result = await fetchProviderModels({ provider: 'openai', apiKey: 'k', fetchFn });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('invalid JSON');
  });
});

describe('provider models cache (#273)', () => {
  let home: string;
  beforeEach(() => {
    home = tempHome();
  });

  const cache = (fetchedAt = new Date().toISOString()): ProviderModelsCache => ({
    version: 1,
    provider: 'nvidia',
    baseURL: '',
    fetchedAt,
    models: [{ id: 'deepseek-ai/deepseek-v4-flash', name: 'DeepSeek V4 Flash' }],
  });

  it('round-trips through an atomic write', () => {
    writeProviderModelsCache(cache(), home);
    expect(fs.existsSync(providerModelsCachePath('nvidia', home))).toBe(true);
    expect(readProviderModelsCache('nvidia', home)?.models[0].id).toBe('deepseek-ai/deepseek-v4-flash');
  });

  it('reads corrupt / wrong-version caches as absent', () => {
    fs.mkdirSync(path.join(home, 'catalog'), { recursive: true });
    fs.writeFileSync(providerModelsCachePath('nvidia', home), '{nope');
    expect(readProviderModelsCache('nvidia', home)).toBeUndefined();
    fs.writeFileSync(providerModelsCachePath('nvidia', home), JSON.stringify({ version: 99, models: [] }));
    expect(readProviderModelsCache('nvidia', home)).toBeUndefined();
  });

  it('reads as absent when the base URL differs (#298)', () => {
    writeProviderModelsCache({ ...cache(), baseURL: 'https://a.example/v1' }, home);
    expect(readProviderModelsCache('nvidia', home, 'https://b.example/v1')).toBeUndefined();
    expect(readProviderModelsCache('nvidia', home, 'https://a.example/v1')?.models).toHaveLength(1);
    expect(readProviderModelsCache('nvidia', home)).toBeDefined();
  });

  it('computes cache age with an infinity fallback', () => {
    const now = Date.now();
    expect(providerModelsCacheAgeMs(cache(new Date(now - 1000).toISOString()), now)).toBeGreaterThanOrEqual(1000);
    expect(providerModelsCacheAgeMs(cache('garbage'), now)).toBe(Number.POSITIVE_INFINITY);
  });
});

describe('refreshProviderModels (#273)', () => {
  let home: string;
  beforeEach(() => {
    home = tempHome();
  });

  it('skips the network when the cache is fresh', async () => {
    const fetchFn: ModelsFetchFn = async () => {
      throw new Error('should not fetch');
    };
    writeProviderModelsCache(
      {
        version: 1,
        provider: 'openai',
        baseURL: '',
        fetchedAt: new Date().toISOString(),
        models: [{ id: 'cached', name: 'cached' }],
      },
      home,
    );
    const result = await refreshProviderModels({ provider: 'openai', apiKey: 'k', fetchFn, homeDir: home });
    expect(result.fromCache).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual(['cached']);
  });

  it('fetches and writes when forced', async () => {
    writeProviderModelsCache(
      {
        version: 1,
        provider: 'openai',
        baseURL: '',
        fetchedAt: new Date().toISOString(),
        models: [{ id: 'old', name: 'old' }],
      },
      home,
    );
    const fetchFn = fetchQueue(jsonResponse({ data: [{ id: 'fresh-model' }] }));
    const result = await refreshProviderModels({
      provider: 'openai',
      apiKey: 'k',
      fetchFn,
      homeDir: home,
      force: true,
    });
    expect(result.fromCache).toBe(false);
    expect(result.models.map((m) => m.id)).toEqual(['fresh-model']);
    expect(readProviderModelsCache('openai', home)?.models[0].id).toBe('fresh-model');
  });

  it('refetches when the cache is older than the TTL', async () => {
    writeProviderModelsCache(
      {
        version: 1,
        provider: 'openai',
        baseURL: '',
        fetchedAt: new Date(Date.now() - PROVIDER_MODELS_TTL_MS - 1000).toISOString(),
        models: [{ id: 'stale', name: 'stale' }],
      },
      home,
    );
    const fetchFn = fetchQueue(jsonResponse({ data: [{ id: 'new-model' }] }));
    const result = await refreshProviderModels({ provider: 'openai', apiKey: 'k', fetchFn, homeDir: home });
    expect(result.fromCache).toBe(false);
    expect(result.models.map((m) => m.id)).toEqual(['new-model']);
  });

  it('falls back to the cached list when the fetch fails', async () => {
    writeProviderModelsCache(
      {
        version: 1,
        provider: 'openai',
        baseURL: '',
        fetchedAt: new Date(0).toISOString(),
        models: [{ id: 'cached', name: 'cached' }],
      },
      home,
    );
    const fetchFn = fetchQueue(jsonResponse({}, 500));
    const result = await refreshProviderModels({
      provider: 'openai',
      apiKey: 'k',
      fetchFn,
      homeDir: home,
      force: true,
    });
    expect(result.ok).toBe(false);
    expect(result.fromCache).toBe(true);
    expect(result.models.map((m) => m.id)).toEqual(['cached']);
    expect(result.error).toContain('HTTP 500');
  });
});

describe('unservedModelNote (#296)', () => {
  const served = [{ id: 'gpt-4o', name: 'gpt-4o' }];
  it('stays quiet when the configured model is served', () => {
    expect(unservedModelNote('gpt-4o', served)).toBeUndefined();
  });
  it('ignores the variant suffix', () => {
    expect(unservedModelNote('gpt-4o#high', served)).toBeUndefined();
  });
  it('warns when the configured model is not reported', () => {
    expect(unservedModelNote('retired-model', served)).toContain('not reported');
  });
  it('never warns without a configured model or a live list', () => {
    expect(unservedModelNote(undefined, served)).toBeUndefined();
    expect(unservedModelNote('gpt-4o', [])).toBeUndefined();
  });
});

import { describe, expect, it, vi, afterEach } from 'vitest';
import {
  getModelsListUrl,
  getProviderProbeUrl,
  probeProviderKey,
  PROVIDER_PROBE_URLS,
  providerProbeHeaders,
} from '../src/utils/provider-endpoints';

describe('provider endpoints (#272)', () => {
  it('returns the public endpoint per provider', () => {
    expect(getProviderProbeUrl('openai')).toBe('https://api.openai.com/v1/models');
    expect(getProviderProbeUrl('nvidia')).toBe('https://integrate.api.nvidia.com/v1/models');
    expect(getProviderProbeUrl('anthropic')).toBe('https://api.anthropic.com/v1/messages');
  });

  it('returns undefined for unknown providers', () => {
    expect(getProviderProbeUrl('somecloud')).toBeUndefined();
  });

  it('honors a custom base URL, trimming trailing slashes', () => {
    expect(getProviderProbeUrl('openai', 'https://proxy.example/v1/')).toBe('https://proxy.example/v1/models');
    expect(getProviderProbeUrl('nvidia', 'http://localhost:8080/v1')).toBe('http://localhost:8080/v1/models');
  });

  it('keeps the anthropic endpoint shape even with a custom base URL', () => {
    expect(getProviderProbeUrl('anthropic', 'https://proxy.example')).toBe('https://api.anthropic.com/v1/messages');
  });

  it('builds bearer headers, plus anthropic extras', () => {
    expect(providerProbeHeaders('groq', 'k')).toEqual({ Authorization: 'Bearer k' });
    expect(providerProbeHeaders('anthropic', 'k')).toEqual({
      Authorization: 'Bearer k',
      'x-api-key': 'k',
      'anthropic-version': '2023-06-01',
    });
  });

  it('covers every hosted provider the CLI can validate', () => {
    for (const provider of ['openai', 'anthropic', 'groq', 'nvidia', 'deepseek', 'together']) {
      expect(PROVIDER_PROBE_URLS[provider as keyof typeof PROVIDER_PROBE_URLS]).toBeTruthy();
    }
  });

  it('lists models from the right endpoint per provider (#273)', () => {
    expect(getModelsListUrl('openai')).toBe('https://api.openai.com/v1/models');
    expect(getModelsListUrl('anthropic')).toBe('https://api.anthropic.com/v1/models');
    expect(getModelsListUrl('ollama')).toBe('http://localhost:11434/api/tags');
    expect(getModelsListUrl('local-server')).toBe('http://localhost:1234/v1/models');
    expect(getModelsListUrl('openai', 'https://proxy.example/v1/')).toBe('https://proxy.example/v1/models');
    expect(getModelsListUrl('ollama', 'http://box:11434')).toBe('http://box:11434/api/tags');
    expect(getModelsListUrl('somecloud')).toBeUndefined();
  });
});

describe('probeProviderKey (#302)', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('reports ok on 200 and sends the auth headers', async () => {
    const calls: { url: string; headers: Record<string, string> }[] = [];
    vi.stubGlobal('fetch', async (url: string, init: { headers: Record<string, string> }) => {
      calls.push({ url, headers: init.headers });
      return { ok: true, status: 200 };
    });
    expect(await probeProviderKey('groq', 'k')).toEqual({ ok: true, status: 200 });
    expect(calls[0].url).toBe('https://api.groq.com/openai/v1/models');
    expect(calls[0].headers.Authorization).toBe('Bearer k');
  });

  it('honors a custom base URL', async () => {
    const urls: string[] = [];
    vi.stubGlobal('fetch', async (url: string) => {
      urls.push(url);
      return { ok: true, status: 200 };
    });
    await probeProviderKey('nvidia', 'k', 'https://proxy.example/v1');
    expect(urls[0]).toBe('https://proxy.example/v1/models');
  });

  it('maps 401/403 and 429 to clear errors', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 401 }));
    expect((await probeProviderKey('openai', 'k')).error).toContain('rejected');
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 429 }));
    expect((await probeProviderKey('openai', 'k')).error).toContain('Rate limited');
  });

  it('maps other statuses and network errors', async () => {
    vi.stubGlobal('fetch', async () => ({ ok: false, status: 500 }));
    expect((await probeProviderKey('openai', 'k')).error).toContain('500');
    vi.stubGlobal('fetch', async () => {
      throw new Error('boom');
    });
    expect((await probeProviderKey('openai', 'k')).error).toContain('boom');
    vi.stubGlobal('fetch', async () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    });
    expect((await probeProviderKey('openai', 'k')).error).toContain('timed out');
  });

  it('skips unknown providers instead of failing', async () => {
    expect(await probeProviderKey('somecloud', 'k')).toEqual({ ok: true });
  });
});

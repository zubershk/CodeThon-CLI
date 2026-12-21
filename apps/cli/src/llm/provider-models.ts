import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from '../utils/home';
import type { ProviderType } from './providers/index';
import { getModelsListUrl, providerProbeHeaders } from '../utils/provider-endpoints';

/**
 * Live model discovery (#273): ask the configured provider API which
 * models it actually serves, using the stored key and base URL.
 *
 * Design mirrors the models.dev catalog (model-catalog.ts): a
 * versioned, TTL'd, atomically-written cache under CODETHON_HOME
 * (`catalog/provider-models-<provider>.json`), defensive parsing,
 * and offline-tolerant semantics - a failed fetch never blocks the
 * CLI, it just leaves the last known list in place.
 */

export interface LiveModel {
  id: string;
  name: string;
}

export interface ProviderModelsCache {
  version: number;
  provider: ProviderType;
  /** Base URL the list was fetched from ('' = provider default). */
  baseURL: string;
  fetchedAt: string;
  models: LiveModel[];
}

export const PROVIDER_MODELS_CACHE_VERSION = 1;
export const PROVIDER_MODELS_TTL_MS = 24 * 60 * 60 * 1000;

/** Non-chat entries that pollute OpenAI-compatible /models lists. Conservative on purpose: an unfiltered ID is harmless, a wrongly hidden one is not. */
const NON_CHAT_PATTERNS: RegExp[] = [
  /embed/i,
  /whisper/i,
  /(^|[-_/])tts([-_/]|$)/i,
  /text-to-speech/i,
  /dall-e/i,
  /moderation/i,
  /rerank/i,
  /stable-diffusion/i,
  /sdxl/i,
];

export function isChatModelId(id: string): boolean {
  return !NON_CHAT_PATTERNS.some((re) => re.test(id));
}

export function filterChatModels(models: LiveModel[], includeAll = false): LiveModel[] {
  return includeAll ? models : models.filter((m) => isChatModelId(m.id));
}

/**
 * Warning when the configured model is not among the IDs the provider
 * reports (#296): catches registry/API drift instead of failing at
 * request time. Variant suffixes (`model#high`) are ignored; an empty
 * list (no live data) never warns.
 */
export function unservedModelNote(configuredModelId: string | undefined, models: LiveModel[]): string | undefined {
  if (!configuredModelId || models.length === 0) return undefined;
  const bare = configuredModelId.split('#')[0];
  if (models.some((m) => m.id === bare)) return undefined;
  return `Configured model "${bare}" is not reported by the provider API - run ct model to pick a served one.`;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/**
 * Defensive parse of a provider models payload. Supports the
 * OpenAI-style `{ data: [{ id }] }`, Anthropic's
 * `{ data: [{ id, display_name }] }`, Ollama's
 * `{ models: [{ name }] }`, and plain arrays of strings/objects.
 * Never throws; unknown entries are skipped.
 */
export function parseModelsPayload(payload: unknown): LiveModel[] {
  const out: LiveModel[] = [];
  const seen = new Set<string>();
  const push = (id: unknown, name?: unknown) => {
    if (typeof id !== 'string') return;
    const clean = id.trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    out.push({ id: clean, name: typeof name === 'string' && name.trim() ? name.trim() : clean });
  };

  const pushEntry = (entry: unknown) => {
    if (typeof entry === 'string') return push(entry);
    if (!isRecord(entry)) return;
    push(entry.id ?? entry.modelId ?? entry.model ?? entry.name, entry.name ?? entry.display_name);
  };

  if (Array.isArray(payload)) {
    payload.forEach(pushEntry);
  } else if (isRecord(payload)) {
    const list = Array.isArray(payload.data)
      ? payload.data
      : Array.isArray(payload.models)
        ? payload.models
        : undefined;
    list?.forEach(pushEntry);
  }
  return out;
}

export interface ModelsFetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type ModelsFetchFn = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<ModelsFetchResponse>;

const defaultFetchFn: ModelsFetchFn = async (url, init) => {
  const res = await fetch(url, { headers: init.headers, signal: init.signal });
  return {
    status: res.status,
    headers: { get: (name: string) => res.headers.get(name) },
    text: () => res.text(),
  };
};

export interface FetchProviderModelsOptions {
  provider: ProviderType;
  apiKey?: string;
  baseURL?: string;
  fetchFn?: ModelsFetchFn;
  timeoutMs?: number;
}

export interface FetchProviderModelsResult {
  ok: boolean;
  models: LiveModel[];
  status?: number;
  error?: string;
}

/**
 * GET the provider's model list. Follows Anthropic pagination
 * (`has_more`/`last_id`, capped at 10 pages). Returns `ok: false`
 * with an error instead of throwing.
 */
export async function fetchProviderModels(opts: FetchProviderModelsOptions): Promise<FetchProviderModelsResult> {
  const url = getModelsListUrl(opts.provider, opts.baseURL);
  if (!url) return { ok: false, models: [], error: `no models endpoint known for ${opts.provider}` };

  const fetchFn = opts.fetchFn ?? defaultFetchFn;
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const headers = opts.apiKey ? providerProbeHeaders(opts.provider, opts.apiKey) : {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    const collected: LiveModel[] = [];
    let nextUrl: string | undefined = url;
    let status = 0;
    for (let page = 0; nextUrl && page < 10; page++) {
      const res = await fetchFn(nextUrl, { headers, signal: controller.signal });
      status = res.status;
      if (res.status < 200 || res.status >= 300) {
        return { ok: false, models: [], status: res.status, error: `HTTP ${res.status} from ${nextUrl}` };
      }
      let payload: unknown;
      try {
        payload = JSON.parse(await res.text());
      } catch {
        return { ok: false, models: [], status, error: `invalid JSON from ${nextUrl}` };
      }
      collected.push(...parseModelsPayload(payload));
      // Anthropic pagination: { has_more, last_id }
      let afterId: string | undefined;
      if (isRecord(payload) && payload.has_more === true && typeof payload.last_id === 'string') {
        afterId = payload.last_id;
      }
      nextUrl = afterId ? `${url}?after_id=${encodeURIComponent(afterId)}&limit=1000` : undefined;
    }
    const seen = new Set<string>();
    const models = collected.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
    return { ok: true, models, status };
  } catch (err) {
    return {
      ok: false,
      models: [],
      error: controller.signal.aborted
        ? `models fetch timed out after ${timeoutMs}ms`
        : `models fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function providerModelsCachePath(provider: ProviderType, homeDir: string = getCodeThonHome()): string {
  return path.join(homeDir, 'catalog', `provider-models-${provider}.json`);
}

/** Read + validate the cache; corrupt/version-mismatched files read as absent (never throws). With `expectedBaseURL` set, a cache fetched from another endpoint also reads as absent (#298). */
export function readProviderModelsCache(
  provider: ProviderType,
  homeDir: string = getCodeThonHome(),
  expectedBaseURL?: string,
): ProviderModelsCache | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(providerModelsCachePath(provider, homeDir), 'utf-8'));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.version !== PROVIDER_MODELS_CACHE_VERSION || !Array.isArray(parsed.models)) {
    return undefined;
  }
  const baseURL = typeof parsed.baseURL === 'string' ? parsed.baseURL : '';
  if (expectedBaseURL !== undefined && baseURL !== expectedBaseURL) return undefined;
  const models = parsed.models
    .filter((m): m is Record<string, unknown> => isRecord(m) && typeof m.id === 'string')
    .map((m) => ({ id: m.id as string, name: typeof m.name === 'string' ? (m.name as string) : (m.id as string) }));
  return {
    version: PROVIDER_MODELS_CACHE_VERSION,
    provider,
    baseURL,
    fetchedAt: typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : '',
    models,
  };
}

/** Atomic write (tmp + rename). */
export function writeProviderModelsCache(cache: ProviderModelsCache, homeDir: string = getCodeThonHome()): void {
  const file = providerModelsCachePath(cache.provider, homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
}

export function providerModelsCacheAgeMs(cache: ProviderModelsCache, now: number = Date.now()): number {
  const fetched = Date.parse(cache.fetchedAt);
  return Number.isFinite(fetched) ? Math.max(0, now - fetched) : Number.POSITIVE_INFINITY;
}

export interface RefreshProviderModelsOptions extends FetchProviderModelsOptions {
  homeDir?: string;
  now?: number;
  ttlMs?: number;
  force?: boolean;
}

export interface RefreshProviderModelsResult {
  ok: boolean;
  models: LiveModel[];
  fromCache: boolean;
  fetchedAt?: string;
  status?: number;
  error?: string;
}

/**
 * Cache-aware fetch: fresh caches skip the network unless forced;
 * a failed fetch degrades to the cached list (ok: false + error, but
 * models still populated when a stale cache exists).
 */
export async function refreshProviderModels(opts: RefreshProviderModelsOptions): Promise<RefreshProviderModelsResult> {
  const homeDir = opts.homeDir ?? getCodeThonHome();
  const ttlMs = opts.ttlMs ?? PROVIDER_MODELS_TTL_MS;
  const now = opts.now ?? Date.now();
  // Endpoint-aware read (#298): never reuse another base URL's list.
  const cached = readProviderModelsCache(opts.provider, homeDir, opts.baseURL ?? '');

  if (!opts.force && cached && providerModelsCacheAgeMs(cached, now) < ttlMs) {
    return { ok: true, models: cached.models, fromCache: true, fetchedAt: cached.fetchedAt };
  }

  const fetched = await fetchProviderModels(opts);
  if (fetched.ok) {
    const cache: ProviderModelsCache = {
      version: PROVIDER_MODELS_CACHE_VERSION,
      provider: opts.provider,
      baseURL: opts.baseURL ?? '',
      fetchedAt: new Date(now).toISOString(),
      models: fetched.models,
    };
    writeProviderModelsCache(cache, homeDir);
    return { ok: true, models: fetched.models, fromCache: false, fetchedAt: cache.fetchedAt };
  }
  return {
    ok: false,
    models: cached?.models ?? [],
    fromCache: !!cached,
    fetchedAt: cached?.fetchedAt,
    status: fetched.status,
    error: fetched.error,
  };
}

import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from '../utils/home';
import type { ProviderType } from './providers/index';

/**
 * External model catalog sync (#166, epic #159): `ct model sync`
 * fetches a models.dev-style catalog into a versioned, TTL'd cache
 * under CODETHON_HOME (`catalog/models-cache.json`). The merged view
 * (see model-registry) places the external catalog UNDER the curated
 * registry — curated entries always win conflicts — and is fully
 * offline-tolerant: missing/stale/corrupt cache changes nothing
 * about existing configs, and listing/resolution never touch the
 * network. Only providers this CLI can actually run are kept;
 * entries for unsupported providers are counted and skipped.
 */

export interface CatalogModel {
  provider: ProviderType;
  modelId: string;
  displayName: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** USD per 1M tokens. */
  pricing?: { input: number; output: number };
  supportsTools?: boolean;
}

export interface CatalogCache {
  version: number;
  fetchedAt: string;
  etag?: string;
  sourceUrl: string;
  models: CatalogModel[];
}

export const CATALOG_CACHE_VERSION = 1;
export const DEFAULT_CATALOG_URL = 'https://models.dev/api.json';
export const CATALOG_URL_ENV_VAR = 'CODETHON_MODEL_CATALOG_URL';
export const DEFAULT_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;

const PROVIDER_ALIASES: Record<string, ProviderType> = {
  openai: 'openai',
  anthropic: 'anthropic',
  groq: 'groq',
  deepseek: 'deepseek',
  together: 'together',
  nvidia: 'nvidia',
  ollama: 'ollama',
  'local-server': 'local-server',
  lmstudio: 'local-server',
  'lm-studio': 'local-server',
};

export function mapCatalogProvider(raw: unknown): ProviderType | undefined {
  if (typeof raw !== 'string') return undefined;
  return PROVIDER_ALIASES[raw.trim().toLowerCase()];
}

type Warn = (msg: string) => void;
const defaultWarn: Warn = (msg) => console.error(`[codethon] warning: ${msg}`);

const warnedCacheIssues = new Set<string>();
function warnOnce(key: string, msg: string, warn: Warn): void {
  if (warnedCacheIssues.has(key)) return;
  warnedCacheIssues.add(key);
  warn(msg);
}

/** Test seam: forget warn-once and in-memory cache state. */
export function resetCatalogStateForTest(): void {
  warnedCacheIssues.clear();
  memCache = undefined;
}

export function catalogCachePath(homeDir: string = getCodeThonHome()): string {
  return path.join(homeDir, 'catalog', 'models-cache.json');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function positiveFinite(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined;
}

function pricingFrom(raw: unknown): { input: number; output: number } | undefined {
  if (!isRecord(raw)) return undefined;
  const input = typeof raw.input === 'number' && Number.isFinite(raw.input) && raw.input >= 0 ? raw.input : undefined;
  const output =
    typeof raw.output === 'number' && Number.isFinite(raw.output) && raw.output >= 0 ? raw.output : undefined;
  return input !== undefined && output !== undefined ? { input, output } : undefined;
}

function catalogModelFromParts(
  provider: ProviderType,
  modelId: string,
  entry: Record<string, unknown>,
): CatalogModel | undefined {
  if (!modelId.trim()) return undefined;
  const displayName =
    typeof entry.name === 'string' && entry.name.trim()
      ? entry.name.trim()
      : typeof entry.displayName === 'string' && entry.displayName.trim()
        ? entry.displayName.trim()
        : modelId;
  const limit = isRecord(entry.limit) ? entry.limit : undefined;
  const contextWindow =
    positiveFinite(entry.contextWindow) ?? positiveFinite(entry.context) ?? positiveFinite(limit?.context);
  const maxOutputTokens =
    positiveFinite(entry.maxOutputTokens) ?? positiveFinite(entry.maxOutput) ?? positiveFinite(limit?.output);
  const pricing = pricingFrom(entry.pricing) ?? pricingFrom(entry.cost);
  const supportsTools =
    typeof entry.tool_call === 'boolean'
      ? entry.tool_call
      : typeof entry.supportsTools === 'boolean'
        ? entry.supportsTools
        : typeof entry.tools === 'boolean'
          ? entry.tools
          : undefined;
  return {
    provider,
    modelId: modelId.trim(),
    displayName,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
    ...(pricing ? { pricing } : {}),
    ...(supportsTools !== undefined ? { supportsTools } : {}),
  };
}

export interface ParseCatalogResult {
  models: CatalogModel[];
  skippedProviders: number;
  skippedModels: number;
}

/**
 * Defensive parse of an external catalog payload. Supports the
 * models.dev shape (`{provider: {models: {id: {...}}}}`) and a flat
 * array of model entries. Unknown fields are ignored; missing
 * fields degrade to undefined (registry fallbacks apply at resolve
 * time). Never throws.
 */
export function parseExternalCatalog(payload: unknown): ParseCatalogResult {
  const models: CatalogModel[] = [];
  const seen = new Set<string>();
  let skippedProviders = 0;
  let skippedModels = 0;
  const push = (m: CatalogModel | undefined) => {
    if (!m) {
      skippedModels++;
      return;
    }
    const key = `${m.provider}:${m.modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    models.push(m);
  };

  if (Array.isArray(payload)) {
    for (const entry of payload) {
      if (!isRecord(entry)) {
        skippedModels++;
        continue;
      }
      const provider = mapCatalogProvider(entry.provider);
      if (!provider) {
        skippedProviders++;
        continue;
      }
      const modelId = typeof entry.id === 'string' ? entry.id : typeof entry.modelId === 'string' ? entry.modelId : '';
      push(catalogModelFromParts(provider, modelId, entry));
    }
    return { models, skippedProviders, skippedModels };
  }

  if (isRecord(payload)) {
    for (const [providerId, providerEntry] of Object.entries(payload)) {
      const provider = mapCatalogProvider(providerId);
      if (!provider) {
        // Count once per unsupported provider that actually carries models.
        if (isRecord(providerEntry) && isRecord(providerEntry.models) && Object.keys(providerEntry.models).length > 0) {
          skippedProviders++;
        }
        continue;
      }
      if (!isRecord(providerEntry) || !isRecord(providerEntry.models)) {
        skippedModels++;
        continue;
      }
      for (const [modelId, entry] of Object.entries(providerEntry.models)) {
        if (!isRecord(entry)) {
          skippedModels++;
          continue;
        }
        push(catalogModelFromParts(provider, modelId, entry));
      }
    }
    return { models, skippedProviders, skippedModels };
  }

  return { models, skippedProviders, skippedModels: 1 };
}

/** Read + validate the on-disk cache. Corrupt/version-mismatched caches warn once and read as absent. */
export function readCatalogCache(
  homeDir: string = getCodeThonHome(),
  warn: Warn = defaultWarn,
): CatalogCache | undefined {
  const file = catalogCachePath(homeDir);
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    warnOnce(
      `${file}:corrupt`,
      `model catalog cache ${file} is corrupt (ignoring it; run ct model sync to refresh)`,
      warn,
    );
    return undefined;
  }
  if (!isRecord(parsed) || parsed.version !== CATALOG_CACHE_VERSION || !Array.isArray(parsed.models)) {
    warnOnce(
      `${file}:version`,
      `model catalog cache ${file} has an unsupported format/version (ignoring it; run ct model sync to refresh)`,
      warn,
    );
    return undefined;
  }
  const models = (parsed.models as unknown[]).filter(
    (m): m is CatalogModel =>
      isRecord(m) &&
      typeof m.modelId === 'string' &&
      typeof m.provider === 'string' &&
      !!mapCatalogProvider(m.provider),
  );
  return {
    version: CATALOG_CACHE_VERSION,
    fetchedAt: typeof parsed.fetchedAt === 'string' ? parsed.fetchedAt : '',
    ...(typeof parsed.etag === 'string' && parsed.etag ? { etag: parsed.etag } : {}),
    sourceUrl: typeof parsed.sourceUrl === 'string' ? parsed.sourceUrl : '',
    models,
  };
}

/** Atomically write the cache (tmp + rename). */
export function writeCatalogCache(cache: CatalogCache, homeDir: string = getCodeThonHome()): void {
  const file = catalogCachePath(homeDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), 'utf-8');
  fs.renameSync(tmp, file);
  memCache = undefined;
}

let memCache: { path: string; mtimeMs: number; models: CatalogModel[] } | undefined;

/**
 * Cached catalog models for merged listing/resolution. In-memory
 * memo keyed by path+mtime (reloaded when the file changes); stale
 * caches are used as-is, corrupt/missing read as empty. Never throws
 * and never touches the network.
 */
export function loadCatalogModels(homeDir: string = getCodeThonHome(), warn: Warn = defaultWarn): CatalogModel[] {
  const file = catalogCachePath(homeDir);
  let mtimeMs: number | undefined;
  try {
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    memCache = undefined;
    return [];
  }
  if (memCache && memCache.path === file && memCache.mtimeMs === mtimeMs) return memCache.models;
  const cache = readCatalogCache(homeDir, warn);
  const models = cache?.models ?? [];
  memCache = { path: file, mtimeMs, models };
  return models;
}

export function findCatalogModel(
  provider: ProviderType,
  modelId: string,
  homeDir: string = getCodeThonHome(),
): CatalogModel | undefined {
  return loadCatalogModels(homeDir).find((m) => m.provider === provider && m.modelId === modelId);
}

export function catalogAgeMs(cache: CatalogCache, now: number = Date.now()): number {
  const fetched = Date.parse(cache.fetchedAt);
  return Number.isFinite(fetched) ? Math.max(0, now - fetched) : Number.POSITIVE_INFINITY;
}

export interface CatalogFetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type CatalogFetchFn = (
  url: string,
  init: { headers: Record<string, string>; signal: AbortSignal },
) => Promise<CatalogFetchResponse>;

export interface SyncCatalogOptions {
  url?: string;
  homeDir?: string;
  fetchFn?: CatalogFetchFn;
  now?: number;
  ttlMs?: number;
  force?: boolean;
  timeoutMs?: number;
  warn?: Warn;
}

export interface SyncCatalogResult {
  ok: boolean;
  updated: boolean;
  notModified?: boolean;
  skippedFresh?: boolean;
  fetchedAt: string;
  sourceUrl: string;
  models: number;
  skippedProviders: number;
  skippedModels: number;
  error?: string;
}

const defaultFetchFn: CatalogFetchFn = async (url, init) => {
  const res = await fetch(url, { headers: init.headers, signal: init.signal });
  return {
    status: res.status,
    headers: { get: (name: string) => res.headers.get(name) },
    text: () => res.text(),
  };
};

/**
 * Fetch + cache the external catalog. Fresh caches (< TTL) skip the
 * network unless forced; conditional requests use the stored ETag.
 * Failures warn-and-continue semantics: `ok: false` with `error`,
 * and any existing (stale) cache is left untouched and still usable.
 */
export async function syncModelCatalog(opts: SyncCatalogOptions = {}): Promise<SyncCatalogResult> {
  const warn = opts.warn ?? defaultWarn;
  const homeDir = opts.homeDir ?? getCodeThonHome();
  const sourceUrl = opts.url ?? process.env[CATALOG_URL_ENV_VAR]?.trim() ?? DEFAULT_CATALOG_URL;
  const ttlMs = opts.ttlMs ?? DEFAULT_CATALOG_TTL_MS;
  const now = opts.now ?? Date.now();
  const existing = readCatalogCache(homeDir, warn);

  if (!opts.force && existing && catalogAgeMs(existing, now) < ttlMs) {
    return {
      ok: true,
      updated: false,
      skippedFresh: true,
      fetchedAt: existing.fetchedAt,
      sourceUrl: existing.sourceUrl || sourceUrl,
      models: existing.models.length,
      skippedProviders: 0,
      skippedModels: 0,
    };
  }

  const timeoutMs = opts.timeoutMs ?? 15_000;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (existing?.etag) headers['If-None-Match'] = existing.etag;
    const res = await (opts.fetchFn ?? defaultFetchFn)(sourceUrl, { headers, signal: controller.signal });

    if (res.status === 304 && existing) {
      const refreshed: CatalogCache = { ...existing, fetchedAt: new Date(now).toISOString() };
      writeCatalogCache(refreshed, homeDir);
      return {
        ok: true,
        updated: false,
        notModified: true,
        fetchedAt: refreshed.fetchedAt,
        sourceUrl,
        models: existing.models.length,
        skippedProviders: 0,
        skippedModels: 0,
      };
    }
    if (res.status < 200 || res.status >= 300) {
      return {
        ok: false,
        updated: false,
        fetchedAt: existing?.fetchedAt ?? '',
        sourceUrl,
        models: existing?.models.length ?? 0,
        skippedProviders: 0,
        skippedModels: 0,
        error: `catalog fetch failed: HTTP ${res.status} from ${sourceUrl}`,
      };
    }

    const text = await res.text();
    let payload: unknown;
    try {
      payload = JSON.parse(text);
    } catch {
      return {
        ok: false,
        updated: false,
        fetchedAt: existing?.fetchedAt ?? '',
        sourceUrl,
        models: existing?.models.length ?? 0,
        skippedProviders: 0,
        skippedModels: 0,
        error: `catalog response from ${sourceUrl} is not valid JSON`,
      };
    }
    const parsed = parseExternalCatalog(payload);
    const cache: CatalogCache = {
      version: CATALOG_CACHE_VERSION,
      fetchedAt: new Date(now).toISOString(),
      ...(res.headers.get('etag')
        ? { etag: res.headers.get('etag') as string }
        : existing?.etag
          ? { etag: existing.etag }
          : {}),
      sourceUrl,
      models: parsed.models,
    };
    writeCatalogCache(cache, homeDir);
    return {
      ok: true,
      updated: true,
      fetchedAt: cache.fetchedAt,
      sourceUrl,
      models: parsed.models.length,
      skippedProviders: parsed.skippedProviders,
      skippedModels: parsed.skippedModels,
    };
  } catch (err) {
    const aborted = controller.signal.aborted;
    return {
      ok: false,
      updated: false,
      fetchedAt: existing?.fetchedAt ?? '',
      sourceUrl,
      models: existing?.models.length ?? 0,
      skippedProviders: 0,
      skippedModels: 0,
      error: aborted
        ? `catalog fetch timed out after ${timeoutMs}ms (${sourceUrl})`
        : `catalog fetch failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

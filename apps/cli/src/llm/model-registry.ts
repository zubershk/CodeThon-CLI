import type { ProviderType } from './providers/index';
import { findCatalogModel, loadCatalogModels, type CatalogModel } from './model-catalog';

export interface ModelInfo {
  provider: ProviderType;
  modelId: string;
  displayName: string;
  contextWindow: number;
  maxOutputTokens: number;
  /** USD per 1M tokens. Undefined when unknown; 0 means free/local. */
  pricing?: { input: number; output: number };
  supportsTools: boolean;
  supportsStructuredOutputs?: boolean;
  /** Native image input support (#168). Undefined = not flagged vision-capable (degrades to an explicit note). */
  supportsImages?: boolean;
  recommended?: boolean;
  /** Declared reasoning-effort variants selectable via `model#variant` (#165). */
  variants?: string[];
  /** Provenance in merged listings (#166): curated registry entries win over catalog ones. */
  source?: 'registry' | 'catalog';
}

export const PROVIDER_ENV_KEYS: Partial<Record<ProviderType, string>> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  groq: 'GROQ_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  together: 'TOGETHER_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
};

/**
 * Single source of truth for model capabilities/pricing/defaults.
 * Replaces the formerly divergent catalogs in auto-detect.ts,
 * vendor/shared-types (AVAILABLE_MODELS), commands/onboard.ts
 * (PROVIDER_MODELS, was dead code), and the per-provider cost tables
 * in the old hand-rolled provider implementations.
 */
export const MODEL_REGISTRY: ModelInfo[] = [
  // OpenAI
  {
    provider: 'openai',
    modelId: 'gpt-4o',
    displayName: 'GPT-4o',
    contextWindow: 128000,
    maxOutputTokens: 16384,
    pricing: { input: 2.5, output: 10 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    recommended: true,
    variants: ['low', 'medium', 'high'],
  },
  {
    provider: 'openai',
    modelId: 'gpt-4o-mini',
    displayName: 'GPT-4o Mini',
    contextWindow: 128000,
    maxOutputTokens: 16384,
    pricing: { input: 0.15, output: 0.6 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    variants: ['low', 'medium', 'high'],
  },
  {
    provider: 'openai',
    modelId: 'gpt-4.1',
    displayName: 'GPT-4.1',
    contextWindow: 128000,
    maxOutputTokens: 16384,
    pricing: { input: 2.5, output: 10 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    variants: ['low', 'medium', 'high'],
  },
  {
    provider: 'openai',
    modelId: 'o3',
    displayName: 'o3',
    contextWindow: 200000,
    maxOutputTokens: 100000,
    pricing: { input: 15, output: 60 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    variants: ['low', 'medium', 'high'],
  },
  {
    provider: 'openai',
    modelId: 'o4-mini',
    displayName: 'o4 Mini',
    contextWindow: 200000,
    maxOutputTokens: 100000,
    pricing: { input: 3, output: 12 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    variants: ['low', 'medium', 'high'],
  },
  // Anthropic
  {
    provider: 'anthropic',
    modelId: 'claude-sonnet-4-20250514',
    displayName: 'Claude Sonnet 4',
    contextWindow: 200000,
    maxOutputTokens: 8192,
    pricing: { input: 3, output: 15 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    recommended: true,
  },
  {
    provider: 'anthropic',
    modelId: 'claude-3-5-sonnet-20241022',
    displayName: 'Claude 3.5 Sonnet',
    contextWindow: 200000,
    maxOutputTokens: 8192,
    pricing: { input: 3, output: 15 },
    supportsTools: true,
    supportsStructuredOutputs: true,
  },
  {
    provider: 'anthropic',
    modelId: 'claude-3-5-haiku-20241022',
    displayName: 'Claude Haiku 3.5',
    contextWindow: 200000,
    maxOutputTokens: 8192,
    pricing: { input: 0.8, output: 4 },
    supportsTools: true,
    supportsStructuredOutputs: true,
  },
  {
    provider: 'anthropic',
    modelId: 'claude-3-opus-20240229',
    displayName: 'Claude 3 Opus',
    contextWindow: 200000,
    maxOutputTokens: 4096,
    pricing: { input: 15, output: 75 },
    supportsTools: true,
    supportsStructuredOutputs: true,
  },
  // Groq
  {
    provider: 'groq',
    modelId: 'llama-3.3-70b-versatile',
    displayName: 'Llama 3.3 70B',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    pricing: { input: 0, output: 0 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    recommended: true,
  },
  {
    provider: 'groq',
    modelId: 'llama-3.1-8b-instant',
    displayName: 'Llama 3.1 8B',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    pricing: { input: 0, output: 0 },
    supportsTools: true,
    supportsStructuredOutputs: true,
  },
  {
    provider: 'groq',
    modelId: 'mixtral-8x7b-32768',
    displayName: 'Mixtral 8x7B',
    contextWindow: 32768,
    maxOutputTokens: 4096,
    pricing: { input: 0, output: 0 },
    supportsTools: true,
  },
  {
    provider: 'groq',
    modelId: 'gemma2-9b-it',
    displayName: 'Gemma 2 9B',
    contextWindow: 8192,
    maxOutputTokens: 4096,
    pricing: { input: 0, output: 0 },
    supportsTools: false,
  },
  // DeepSeek
  {
    provider: 'deepseek',
    modelId: 'deepseek-chat',
    displayName: 'DeepSeek Chat',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    pricing: { input: 0.14, output: 0.28 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    recommended: true,
  },
  {
    provider: 'deepseek',
    modelId: 'deepseek-reasoner',
    displayName: 'DeepSeek Reasoner',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    pricing: { input: 0.55, output: 2.19 },
    supportsTools: true,
  },
  // Together
  {
    provider: 'together',
    modelId: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
    displayName: 'Llama 3.3 70B Turbo',
    contextWindow: 131072,
    maxOutputTokens: 8192,
    pricing: { input: 0.1, output: 0.1 },
    supportsTools: true,
    recommended: true,
  },
  {
    provider: 'together',
    modelId: 'mistralai/Mixtral-8x22B-Instruct-v0.1',
    displayName: 'Mixtral 8x22B',
    contextWindow: 65536,
    maxOutputTokens: 4096,
    pricing: { input: 0.1, output: 0.1 },
    supportsTools: true,
  },
  // NVIDIA (IDs must exist in the provider's live /v1/models list)
  {
    provider: 'nvidia',
    modelId: 'z-ai/glm-5.3-flash',
    displayName: 'GLM 5.3 Flash',
    contextWindow: 128000,
    maxOutputTokens: 8192,
    pricing: { input: 0, output: 0 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    recommended: true,
  },
  {
    provider: 'nvidia',
    modelId: 'moonshotai/kimi-k3.1-pro',
    displayName: 'Kimi K3.1 Pro',
    contextWindow: 128000,
    maxOutputTokens: 8192,
    pricing: { input: 0, output: 0 },
    supportsTools: true,
  },
  {
    provider: 'nvidia',
    modelId: 'qwen/qwen4-35b-a3b',
    displayName: 'Qwen4 35B A3B',
    contextWindow: 128000,
    maxOutputTokens: 8192,
    pricing: { input: 0, output: 0 },
    supportsTools: true,
  },
  {
    provider: 'nvidia',
    modelId: 'nemotron-3-ultra-550b-a55b',
    displayName: 'Nemotron 3 Ultra 550B A55B',
    contextWindow: 1000000,
    maxOutputTokens: 32768,
    pricing: { input: 0, output: 0 },
    supportsTools: true,
    supportsStructuredOutputs: true,
    variants: ['none', 'medium', 'high'],
  },
  // Ollama (examples; detected local models are dynamic)
  {
    provider: 'ollama',
    modelId: 'llama3.2',
    displayName: 'Llama 3.2',
    contextWindow: 8192,
    maxOutputTokens: 4096,
    pricing: { input: 0, output: 0 },
    supportsTools: true,
    recommended: true,
  },
  {
    provider: 'ollama',
    modelId: 'codellama',
    displayName: 'CodeLlama',
    contextWindow: 16384,
    maxOutputTokens: 4096,
    pricing: { input: 0, output: 0 },
    supportsTools: false,
  },
  {
    provider: 'ollama',
    modelId: 'mistral',
    displayName: 'Mistral',
    contextWindow: 8192,
    maxOutputTokens: 4096,
    pricing: { input: 0, output: 0 },
    supportsTools: false,
  },
  // Local OpenAI-compatible server (placeholder for the model picker)
  {
    provider: 'local-server',
    modelId: 'local-model',
    displayName: 'Local Model',
    contextWindow: 8192,
    maxOutputTokens: 4096,
    pricing: { input: 0, output: 0 },
    supportsTools: false,
    recommended: true,
  },
];

/**
 * Known vision-capable families (#168), flagged conservatively: only
 * models whose first-party APIs accept image parts today. Everything
 * else resolves to false (explicit degradation note) unless the user
 * overrides with CODETHON_MODEL_SUPPORTS_IMAGES=1.
 */
const VISION_MODEL_KEYS = new Set([
  'openai:gpt-4o',
  'openai:gpt-4o-mini',
  'openai:gpt-4.1',
  'openai:o3',
  'openai:o4-mini',
  'anthropic:claude-sonnet-4-20250514',
  'anthropic:claude-3-5-sonnet-20241022',
  'anthropic:claude-3-5-haiku-20241022',
  'anthropic:claude-3-opus-20240229',
]);
for (const m of MODEL_REGISTRY) {
  if (VISION_MODEL_KEYS.has(`${m.provider}:${m.modelId}`)) m.supportsImages = true;
}

export function getModelInfo(provider: ProviderType, modelId: string): ModelInfo | undefined {
  return MODEL_REGISTRY.find((m) => m.provider === provider && m.modelId === modelId);
}

function sortModels(models: ModelInfo[]): ModelInfo[] {
  return models.sort(
    (a, b) =>
      Number(b.recommended ?? false) - Number(a.recommended ?? false) || a.displayName.localeCompare(b.displayName),
  );
}

/**
 * Models for listing/pickers (#166): curated registry entries first
 * (annotated source:'registry' copies), then catalog-only models
 * from the synced external catalog (source:'catalog') that the
 * registry does not cover. With `includeCatalog: false` this is the
 * historical registry-only list (shared references, same order).
 */
export function listModels(provider?: ProviderType, opts: { includeCatalog?: boolean } = {}): ModelInfo[] {
  if (opts.includeCatalog === false) {
    const models = provider ? MODEL_REGISTRY.filter((m) => m.provider === provider) : [...MODEL_REGISTRY];
    return sortModels(models);
  }
  const registry = (provider ? MODEL_REGISTRY.filter((m) => m.provider === provider) : MODEL_REGISTRY).map((m) => ({
    ...m,
    source: 'registry' as const,
  }));
  const covered = new Set(MODEL_REGISTRY.map((m) => `${m.provider}:${m.modelId}`));
  const catalog = loadCatalogModels()
    .filter((c) => !provider || c.provider === provider)
    .filter((c) => !covered.has(`${c.provider}:${c.modelId}`))
    .map((c) => catalogToModelInfo(c, process.env));
  return sortModels([...registry, ...catalog]);
}

/** Recommended model for a provider, else its first registry entry ('' for unknown providers). Registry-only by design (#166): catalog sync never silently changes defaults. */
export function getDefaultModelId(provider: ProviderType): string {
  const models = listModels(provider, { includeCatalog: false });
  return models[0]?.modelId ?? '';
}

export function supportsNativeTools(provider: ProviderType, modelId: string): boolean {
  return resolveModelInfo(provider, modelId).supportsTools;
}

/** Split a `model#variant` suffix off a model id (#165). */
export function splitModelVariant(modelId: string): { modelId: string; variant?: string } {
  const hash = modelId.lastIndexOf('#');
  if (hash <= 0 || hash === modelId.length - 1) return { modelId };
  return { modelId: modelId.slice(0, hash), variant: modelId.slice(hash + 1) };
}

/**
 * Validate a variant against the registry (#165). Returns an error
 * message or null when acceptable. Unknown (custom) models accept any
 * variant — their providers may support effort levels we don't track.
 * Known models reject undeclared variants (including models with no
 * declared variants at all).
 */
export function validateModelVariant(provider: ProviderType, modelId: string, variant?: string): string | null {
  if (!variant) return null;
  const info = getModelInfo(provider, modelId);
  if (!info) return null;
  if (info.variants && info.variants.includes(variant)) return null;
  const available = info.variants && info.variants.length > 0 ? info.variants.join(', ') : '(none declared)';
  return `Unknown variant "${variant}" for ${provider}/${modelId}. Available: ${available}`;
}

/**
 * Per-provider pricing used only when a model has no registry entry
 * (custom/local models). Single source for fallback costs (#121);
 * `ai-sdk.ts` previously carried its own divergent copy.
 */
export const FALLBACK_PRICING: Record<ProviderType, { input: number; output: number }> = {
  openai: { input: 3, output: 6 },
  anthropic: { input: 3, output: 15 },
  groq: { input: 0, output: 0 },
  deepseek: { input: 0.14, output: 0.28 },
  together: { input: 0.1, output: 0.1 },
  nvidia: { input: 3, output: 6 },
  ollama: { input: 0, output: 0 },
  'local-server': { input: 0, output: 0 },
};

const HOSTED_PROVIDERS = new Set<ProviderType>(['openai', 'anthropic', 'groq', 'deepseek', 'together', 'nvidia']);

/**
 * Capability resolution for any model id (#121): exact registry hit
 * wins; unknown/custom models get a sane fallback instead of silent
 * false/zero defaults. Overrides: `CODETHON_CONTEXT_WINDOW` (positive
 * int) for the window, `CODETHON_MODEL_SUPPORTS_TOOLS=1|0` for tool
 * support. Note `getModelInfo` stays exact-match — ContextManager
 * relies on the miss to warn and apply its own window fallback.
 */
/**
 * Catalog-only model → ModelInfo (#166), applying the #121 fallback
 * rules for fields the catalog lacks. Precedence: env overrides
 * (CODETHON_CONTEXT_WINDOW / CODETHON_MODEL_SUPPORTS_TOOLS) >
 * catalog fields > provider fallbacks. Structured outputs are never
 * claimed for catalog-only models.
 */
export function catalogToModelInfo(
  catalog: CatalogModel,
  env: Record<string, string | undefined> = process.env,
): ModelInfo {
  const envWindow = Number.parseInt(env.CODETHON_CONTEXT_WINDOW ?? '', 10);
  const isLocal = catalog.provider === 'ollama' || catalog.provider === 'local-server';
  const toolsEnv = env.CODETHON_MODEL_SUPPORTS_TOOLS;
  const contextWindow =
    Number.isFinite(envWindow) && envWindow > 0 ? envWindow : (catalog.contextWindow ?? (isLocal ? 8192 : 128000));
  const rawMax = catalog.maxOutputTokens ?? 8192;
  return {
    provider: catalog.provider,
    modelId: catalog.modelId,
    displayName: catalog.displayName,
    contextWindow,
    maxOutputTokens: Math.min(rawMax, contextWindow),
    pricing: catalog.pricing ?? FALLBACK_PRICING[catalog.provider],
    supportsTools:
      toolsEnv === '1'
        ? true
        : toolsEnv === '0'
          ? false
          : (catalog.supportsTools ?? HOSTED_PROVIDERS.has(catalog.provider)),
    supportsStructuredOutputs: false,
    source: 'catalog',
  };
}

export function resolveModelInfo(
  provider: ProviderType,
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): ModelInfo {
  const exact = getModelInfo(provider, modelId);
  if (exact) return exact;

  // External catalog (#166): curated registry already missed, so a
  // cache hit fills capabilities/pricing before generic fallbacks.
  const catalog = findCatalogModel(provider, splitModelVariant(modelId).modelId);
  if (catalog) return catalogToModelInfo(catalog, env);

  const envWindow = Number.parseInt(env.CODETHON_CONTEXT_WINDOW ?? '', 10);
  const isLocal = provider === 'ollama' || provider === 'local-server';
  const toolsEnv = env.CODETHON_MODEL_SUPPORTS_TOOLS;
  return {
    provider,
    modelId,
    displayName: modelId,
    contextWindow: Number.isFinite(envWindow) && envWindow > 0 ? envWindow : isLocal ? 8192 : 128000,
    maxOutputTokens: 8192,
    pricing: FALLBACK_PRICING[provider],
    supportsTools: toolsEnv === '1' ? true : toolsEnv === '0' ? false : HOSTED_PROVIDERS.has(provider),
    supportsStructuredOutputs: false,
  };
}

/**
 * Image-input capability (#168): CODETHON_MODEL_SUPPORTS_IMAGES=1|0
 * wins outright; otherwise the registry flag for known models, false
 * for everything else (custom/unknown models degrade to an explicit
 * omission note rather than guessing vision support).
 */
export function modelSupportsImages(
  provider: ProviderType,
  modelId: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const override = env.CODETHON_MODEL_SUPPORTS_IMAGES;
  if (override === '1') return true;
  if (override === '0') return false;
  return getModelInfo(provider, splitModelVariant(modelId).modelId)?.supportsImages ?? false;
}

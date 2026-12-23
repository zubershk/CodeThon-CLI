import chalk from 'chalk';
import type { CommandResult, ModelInfo, ProviderType } from '@codethon/shared-types';
import { AVAILABLE_MODELS } from '@codethon/shared-types';
import { logger } from '../utils';
import { getLLMConfig, setLLMConfig } from '../utils/config';
import { PROVIDER_SETUP } from '../utils/api-error';
import { printActionHints, printHero } from '../utils/experience';
import {
  formatContextWindow,
  getProviderDisplayName,
  hasProviderCredential,
  PROVIDER_ORDER,
} from '../utils/provider-catalog';
import { promptConfirm, promptSelect } from '../utils/prompt';
import { getModelInfo, resolveModelInfo } from '../llm/model-registry';
import { loadCatalogModels, syncModelCatalog } from '../llm/model-catalog';
import {
  filterChatModels,
  PROVIDER_MODELS_TTL_MS,
  providerModelsCacheAgeMs,
  readProviderModelsCache,
  refreshProviderModels,
  unservedModelNote,
  type ProviderModelsCache,
} from '../llm/provider-models';

const PROVIDER_LABELS: Record<string, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  groq: 'Groq (FREE)',
  nvidia: 'NVIDIA (Free tier)',
  deepseek: 'DeepSeek',
  together: 'Together AI',
  ollama: 'Ollama (Local)',
  'local-server': 'LM Studio (Local)',
};

type PickerSource = 'registry' | 'catalog' | 'live';
type PickerModel = ModelInfo & { source: PickerSource };

function pricingLabel(info: { pricing?: { input: number; output: number } }): string {
  return !info.pricing
    ? 'Check pricing'
    : info.pricing.input === 0 && info.pricing.output === 0
      ? 'Free'
      : `$${info.pricing.input}/$${info.pricing.output}`;
}

/**
 * Picker listing (#166, #273): curated AVAILABLE_MODELS first, then
 * catalog-only models from the synced external cache, then live
 * models reported by the provider API (source:'live'). When a live
 * list exists for a provider, entries it did not report are hidden
 * unless `includeAll` - the API is the authority on what works.
 */
export function listPickerModels(opts: { includeAll?: boolean } = {}): PickerModel[] {
  const registry: PickerModel[] = AVAILABLE_MODELS.map((m) => ({ ...m, source: 'registry' as const }));
  const covered = new Set(AVAILABLE_MODELS.map((m) => `${m.provider}:${m.id}`));
  const catalog: PickerModel[] = [];
  for (const c of loadCatalogModels()) {
    if (covered.has(`${c.provider}:${c.modelId}`)) continue;
    const info = resolveModelInfo(c.provider, c.modelId);
    catalog.push({
      id: c.modelId,
      name: c.displayName,
      provider: c.provider,
      contextWindow: info.contextWindow,
      maxOutput: info.maxOutputTokens,
      pricing: pricingLabel(info),
      recommended: false,
      source: 'catalog',
    });
  }

  // Live provider lists (#273): the API's own IDs, cached on disk.
  // Only fresh caches are authoritative, and the active provider's
  // cache must match the configured base URL (#298).
  const llmConfig = getLLMConfig();
  const liveCaches = new Map<ProviderType, ProviderModelsCache>();
  for (const provider of PROVIDER_ORDER) {
    const cache = readProviderModelsCache(
      provider,
      undefined,
      provider === llmConfig.provider ? (llmConfig.baseURL ?? '') : undefined,
    );
    if (!cache || cache.models.length === 0) continue;
    if (providerModelsCacheAgeMs(cache) >= PROVIDER_MODELS_TTL_MS) continue;
    liveCaches.set(provider, cache);
  }
  const existing = new Set([...registry, ...catalog].map((m) => `${m.provider}:${m.id}`));
  const live: PickerModel[] = [];
  for (const [provider, cache] of liveCaches) {
    for (const entry of cache!.models) {
      if (existing.has(`${provider}:${entry.id}`)) continue;
      const info = resolveModelInfo(provider, entry.id);
      live.push({
        id: entry.id,
        name: entry.name || info.displayName,
        provider,
        contextWindow: info.contextWindow,
        maxOutput: info.maxOutputTokens,
        pricing: pricingLabel(info),
        recommended: !!info.recommended,
        source: 'live',
      });
    }
  }

  const all = [...registry, ...catalog, ...live];
  if (opts.includeAll || liveCaches.size === 0) return all;
  return all.filter(
    (m) =>
      m.source === 'live' ||
      !liveCaches.has(m.provider) ||
      liveCaches.get(m.provider)!.models.some((l) => l.id === m.id),
  );
}

function formatModelEntry(m: PickerModel): string {
  const ctxLabel =
    m.contextWindow >= 1000000
      ? `${(m.contextWindow / 1000000).toFixed(1)}M`
      : m.contextWindow >= 1000
        ? `${(m.contextWindow / 1000).toFixed(0)}K`
        : `${m.contextWindow}`;
  const badge = m.recommended ? chalk.bgHex('#82f7a6').hex('#00110b')(' BEST ') : '';
  const price = m.pricing === 'Free' ? chalk.hex('#82f7a6')('Free') : chalk.hex('#899691')(m.pricing);
  const catalogBadge =
    m.source === 'live'
      ? chalk.hex('#82f7a6')(' live')
      : m.source === 'catalog'
        ? chalk.hex('#899691')(' catalog')
        : '';
  return `${chalk.hex('#f7fff9').bold(m.name)}  ${chalk.hex('#899691')(`${ctxLabel} ctx`)}  ${price}${catalogBadge} ${badge}`;
}

/** `ct model sync` (#166): refresh the external catalog cache. */
export async function modelSyncCommand(force = false): Promise<CommandResult> {
  const result = await syncModelCatalog({ force });
  if (!result.ok) {
    logger.error(`Catalog sync failed: ${result.error}`);
    logger.info('Existing cache (if any) and the curated registry remain in use; nothing was changed.');
    return {
      success: false,
      message: `Catalog sync failed: ${result.error}`,
      data: { ok: false, sourceUrl: result.sourceUrl, models: result.models, error: result.error ?? 'unknown error' },
    };
  }
  if (result.skippedFresh) {
    logger.info('Catalog cache is fresh — skipped fetch (use --force to refresh).');
  } else if (result.notModified) {
    logger.info('Catalog unchanged (server 304).');
  } else {
    logger.info(`Synced ${result.models} models from ${result.sourceUrl}.`);
  }
  logger.labelValue('Models', String(result.models));
  if (result.skippedProviders > 0) logger.labelValue('Skipped providers', String(result.skippedProviders));
  if (result.skippedModels > 0) logger.labelValue('Skipped models', String(result.skippedModels));
  logger.labelValue('Fetched', result.fetchedAt);
  return {
    success: true,
    message: result.skippedFresh
      ? 'Model catalog cache is fresh'
      : result.notModified
        ? 'Model catalog unchanged'
        : `Model catalog synced (${result.models} models)`,
    data: {
      ok: true,
      updated: result.updated,
      sourceUrl: result.sourceUrl,
      models: result.models,
      fetchedAt: result.fetchedAt,
    },
  };
}

/**
 * Warning shown by `ct model list` when the provider has no
 * credential (#279): a public model listing is not a working setup.
 */
export function modelListCredentialNote(provider: string, hasKey: boolean): string | undefined {
  if (hasKey || provider === 'ollama' || provider === 'local-server') return undefined;
  return `No API key configured for ${getProviderDisplayName(provider)} - run ct auth add before executing with these models.`;
}

/**
 * `ct model list` (#273): non-interactive live model list for the
 * active provider - fetches when the cache is stale or `--refresh`
 * is passed, prints the cached list when offline.
 */
export async function modelListCommand(opts: { all?: boolean; refresh?: boolean } = {}): Promise<CommandResult> {
  const config = getLLMConfig();
  const provider = config.provider;
  const result = await refreshProviderModels({
    provider,
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    force: opts.refresh ?? false,
  });
  const models = filterChatModels(result.models, opts.all ?? false);

  logger.section(`${getProviderDisplayName(provider)} models`);
  if (result.error && models.length === 0) {
    logger.error(`Could not fetch models: ${result.error}`);
    return { success: false, message: `Model list unavailable: ${result.error}` };
  }
  if (result.error) logger.warn(`Live fetch failed (${result.error}) - showing the cached list.`);
  for (const m of models) logger.info(`  ${m.id}`);
  const unserved = unservedModelNote(config.model, result.models);
  if (unserved) logger.warn(unserved);
  logger.labelValue('Models', String(models.length));
  logger.labelValue('Source', result.fromCache ? 'cache' : 'live API');
  if (result.fetchedAt) logger.labelValue('Fetched', result.fetchedAt);
  const note = modelListCredentialNote(provider, hasProviderCredential(provider) || Boolean(config.apiKey));
  if (note) logger.warn(note);
  if (!opts.all) logger.info(`  ${chalk.hex('#899691')('(non-chat models hidden; --all shows them)')}`);
  return {
    success: true,
    message: `${models.length} models for ${provider}`,
    data: { provider, models: models.map((m) => m.id) },
  };
}

/**
 * `ct models [provider]` (#335): list available models across providers
 * in `provider/model` format. Filter by provider when specified. Shows
 * context window, pricing, and recommended badges.
 */
export async function modelsListCommand(opts: { provider?: string; all?: boolean } = {}): Promise<CommandResult> {
  const providerFilter = opts.provider;
  const includeAll = opts.all ?? false;

  // Gather models from curated registry + synced catalog.
  const registryModels = AVAILABLE_MODELS.filter((m) => {
    if (providerFilter && m.provider !== providerFilter) return false;
    if (!includeAll && m.contextWindow === 0) return false; // skip non-chat models by default
    return true;
  });

  const catalogModels = loadCatalogModels().filter((c) => {
    if (providerFilter && c.provider !== providerFilter) return false;
    if (!includeAll) return true; // catalog models are all chat models
    return true;
  });

  // Group by provider.
  const providers = [...new Set([...registryModels.map((m) => m.provider), ...catalogModels.map((c) => c.provider)])];
  providers.sort((a, b) => {
    const aIdx = PROVIDER_ORDER.indexOf(a as any);
    const bIdx = PROVIDER_ORDER.indexOf(b as any);
    if (aIdx === -1 && bIdx === -1) return a.localeCompare(b);
    if (aIdx === -1) return 1;
    if (bIdx === -1) return -1;
    return aIdx - bIdx;
  });

  let total = 0;
  for (const p of providers) {
    const label = PROVIDER_LABELS[p] || p;
    const hasKey = hasProviderCredential(p);
    const keyIcon = hasKey ? chalk.hex('#82f7a6')('\u2713') : chalk.hex('#899691')('\u25CB');
    logger.section(`${keyIcon} ${label}`);

    const providerModels = [
      ...registryModels.filter((m) => m.provider === p),
      ...catalogModels.filter(
        (c) => c.provider === p && !registryModels.some((m) => m.provider === c.provider && m.id === c.modelId),
      ),
    ];

    for (const m of providerModels) {
      const modelId = 'modelId' in m ? m.modelId : m.id;
      const info = getModelInfo(p as any, modelId);
      const ctx = info ? formatContextWindow(info.contextWindow) : '?';
      const price = info?.pricing
        ? info.pricing.input === 0 && info.pricing.output === 0
          ? 'Free'
          : `$${info.pricing.input}/${info.pricing.output}`
        : '?';
      const recommended = info?.recommended ? chalk.bgHex('#82f7a6').hex('#00110b')(' BEST ') : '';
      console.log(
        `  ${chalk.hex('#f7fff9').bold(`${p}/${modelId}`)}  ${chalk.hex('#899691')(`${ctx} ctx  ${price}`)} ${recommended}`,
      );
      total++;
    }
  }

  logger.labelValue('Models', String(total));
  if (providerFilter) {
    logger.labelValue('Provider', providerFilter);
  }
  if (!includeAll) {
    logger.info(`  ${chalk.hex('#899691')('(use --all to show non-chat models)')}`);
  }

  return {
    success: true,
    message: `${total} models across ${providers.length} provider(s)`,
    data: { provider: providerFilter, models: total },
  };
}

export async function modelCommand(
  opts: { sync?: boolean; force?: boolean; all?: boolean } = {},
): Promise<CommandResult> {
  if (opts.sync) return modelSyncCommand(opts.force ?? false);
  printHero(
    'Choose a Model',
    'Switch the default model used by CodeThon agents. This changes both the provider and the model when needed.',
    'ready',
    'Model selection',
  );

  // Group models by provider (curated registry + synced catalog + live API, #166/#273)
  const pickerModels = listPickerModels({ includeAll: opts.all });
  const providers = [...new Set(pickerModels.map((m) => m.provider))];
  const modelChoices: any[] = [];

  for (const p of providers) {
    const label = PROVIDER_LABELS[p] || p;
    const hasKey = hasProviderCredential(p);
    const keyIcon = hasKey ? chalk.hex('#82f7a6')('\u2713') : chalk.hex('#899691')('\u25CB');
    modelChoices.push({ separator: chalk.hex('#d7a3ff')(`${keyIcon} ${label}`) });
    const models = pickerModels.filter((m) => m.provider === p);
    for (const m of models) {
      modelChoices.push({ name: `  ${formatModelEntry(m)}`, value: `${m.provider}:${m.id}` });
    }
  }

  const selectedValue = await promptSelect<string>({
    message: 'Select a model:',
    choices: modelChoices,
  });

  const sep = selectedValue.indexOf(':');
  const modelInfo =
    sep > 0
      ? pickerModels.find((m) => m.provider === selectedValue.slice(0, sep) && m.id === selectedValue.slice(sep + 1))
      : undefined;
  const selectedModel = modelInfo?.id ?? '';
  if (!modelInfo) {
    logger.error('Invalid model selection.');
    return { success: false, message: 'Invalid model selection' };
  }

  const provider: ProviderType = modelInfo.provider;
  const setup = PROVIDER_SETUP[provider];
  if (setup?.envVar && !process.env[setup.envVar]) {
    logger.warn(`${getProviderDisplayName(provider)} is not configured yet.`);
    logger.info(
      `Run ${chalk.hex('#74d7ff')('ct auth add')} to save ${chalk.hex('#ffcf5c')(setup.envVar)} before using this model.`,
    );
    const switchAnyway = await promptConfirm({
      message: 'Switch to this model anyway?',
      defaultValue: false,
    });
    if (!switchAnyway) {
      return { success: false, message: 'Model switch cancelled because provider credentials are missing' };
    }
  }

  setLLMConfig({
    provider,
    model: selectedModel,
    temperature: 0.3,
    maxTokens: modelInfo.maxOutput,
  });

  logger.section('Model Updated');
  logger.labelValue('Model', `${chalk.hex('#f7fff9').bold(modelInfo.name)}`);
  logger.labelValue('Provider', getProviderDisplayName(provider));
  logger.labelValue('Context', `${formatContextWindow(modelInfo.contextWindow)} tokens`);
  logger.labelValue('Max Output', `${(modelInfo.maxOutput / 1024).toFixed(1)}K tokens`);
  logger.labelValue('Pricing', modelInfo.pricing === 'Free' ? chalk.hex('#82f7a6')('Free') : modelInfo.pricing);
  const registryInfo = getModelInfo(provider, selectedModel);
  if (registryInfo?.variants?.length) {
    logger.labelValue(
      'Variants',
      `${registryInfo.variants.join(', ')} (append #<variant> to the model id in config to use)`,
    );
  }

  if (setup?.envVar && !process.env[setup.envVar]) {
    logger.divider();
    logger.info(
      `  ${chalk.hex('#899691')('Note:')} Set ${chalk.hex('#ffcf5c')(setup.envVar)} in your environment or run ${chalk.hex('#74d7ff')('ct auth add')}.`,
    );
  }

  printActionHints(
    'Suggested next actions',
    [
      { command: 'auth test', description: 'Verify the provider responds before a long agent run.' },
      { command: 'status', description: 'Confirm the active provider, model, and current project state.' },
      { command: 'execute "<goal>"', description: 'Start an agent run with the new model.' },
    ],
    '/',
  );

  return {
    success: true,
    message: `Model switched to ${modelInfo.name}`,
    data: { model: selectedModel, provider },
  };
}

import { createProvider } from './providers/index';
import type { LLMMessage, LLMProvider, ProviderConfig, ProviderType } from './providers/index';
import { ProviderError, isAbortError } from './providers/errors';
import { detectAvailableModels, rankModelsByUseCase } from './auto-detect';
import type { DetectedModel } from './auto-detect';

export type UseCase = 'quick' | 'code-generation' | 'analysis' | 'research';

export interface StrategyConfig {
  preferredModels: string[];
  timeout: number;
  maxTokens: number;
}

const USE_CASE_STRATEGIES: Record<UseCase, StrategyConfig> = {
  quick: {
    preferredModels: ['ollama:neural-chat', 'mixtral-8x7b-32768', 'claude-3-5-haiku-20241022'],
    timeout: 10000,
    maxTokens: 500,
  },
  'code-generation': {
    preferredModels: ['gpt-4o', 'claude-3-5-sonnet-20241022', 'deepseek-chat'],
    timeout: 30000,
    maxTokens: 4000,
  },
  analysis: {
    preferredModels: ['claude-3-5-sonnet-20241022', 'gpt-4o', 'mixtral-8x7b-32768'],
    timeout: 20000,
    maxTokens: 2000,
  },
  research: {
    preferredModels: ['claude-3-5-sonnet-20241022', 'gpt-4o'],
    timeout: 60000,
    maxTokens: 3000,
  },
};

const PROVIDER_TYPES: ProviderType[] = [
  'openai',
  'anthropic',
  'groq',
  'deepseek',
  'together',
  'ollama',
  'local-server',
  'nvidia',
];

/**
 * Order candidates for a use case: strategy `preferredModels` first
 * (entries are either plain model ids or `provider:modelId`), then the
 * use-case ranking for everything else. Pure function for testability.
 */
export function orderCandidates(models: DetectedModel[], useCase: UseCase): DetectedModel[] {
  const ranked = rankModelsByUseCase(models, useCase);
  const byKey = new Map<string, DetectedModel>();
  for (const m of ranked) byKey.set(`${m.provider}:${m.modelId}`, m);
  const ordered: DetectedModel[] = [];
  const seen = new Set<string>();
  const push = (m: DetectedModel | undefined) => {
    if (!m) return;
    const key = `${m.provider}:${m.modelId}`;
    if (seen.has(key)) return;
    seen.add(key);
    ordered.push(m);
  };
  for (const pref of USE_CASE_STRATEGIES[useCase].preferredModels) {
    const idx = pref.indexOf(':');
    const maybeProvider = idx > 0 ? pref.slice(0, idx) : '';
    if ((PROVIDER_TYPES as string[]).includes(maybeProvider)) {
      push(byKey.get(pref));
    } else {
      push(ranked.find((m) => m.modelId === pref));
    }
  }
  for (const m of ranked) push(m);
  return ordered;
}

export interface FallbackResult {
  response: string;
  model: string;
  providerName: string;
  usage?: { promptTokens: number; completionTokens: number; totalTokens: number };
}

export class LLMRouter {
  private providers: Map<string, LLMProvider> = new Map();
  private modelConfigs: Map<string, DetectedModel> = new Map();
  private initialized = false;

  async init(): Promise<DetectedModel[]> {
    const models = await detectAvailableModels();
    for (const model of models) {
      this.modelConfigs.set(model.modelId, model);
    }
    this.initialized = true;
    return models;
  }

  getAvailableModels(): DetectedModel[] {
    return Array.from(this.modelConfigs.values());
  }

  async selectBestModel(useCase: UseCase): Promise<{ provider: LLMProvider; config: DetectedModel }> {
    if (!this.initialized) await this.init();

    const ranked = orderCandidates(this.getAvailableModels(), useCase);
    if (ranked.length === 0) {
      throw new Error(`No models available for use case "${useCase}". Set an API key or start a local LLM.`);
    }
    const config = ranked[0];
    const provider = this.getProvider(config);
    return { provider, config };
  }

  async callWithFallback(
    input: string | LLMMessage[],
    useCase: UseCase,
    systemPrompt?: string,
    options?: { abortSignal?: AbortSignal },
  ): Promise<FallbackResult> {
    if (!this.initialized) await this.init();

    const strategy = USE_CASE_STRATEGIES[useCase];
    const messages: LLMMessage[] =
      typeof input === 'string'
        ? [
            ...(systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : []),
            { role: 'user' as const, content: input },
          ]
        : input;

    let lastError: unknown;
    for (const model of orderCandidates(this.getAvailableModels(), useCase)) {
      if (options?.abortSignal?.aborted) {
        throw options.abortSignal.reason ?? new DOMException('aborted', 'AbortError');
      }
      const controller = new AbortController();
      const onParentAbort = () => controller.abort();
      options?.abortSignal?.addEventListener('abort', onParentAbort, { once: true });
      const timer = setTimeout(() => controller.abort(), strategy.timeout);
      try {
        const provider = this.getProvider(model);
        const response = await provider.generate({
          messages,
          maxTokens: strategy.maxTokens,
          abortSignal: controller.signal,
        });
        return {
          response: response.content,
          model: model.modelId,
          providerName: model.provider,
          usage: response.usage,
        };
      } catch (err) {
        if (options?.abortSignal?.aborted || (isAbortError(err) && options?.abortSignal?.aborted)) {
          throw err;
        }
        if (controller.signal.aborted && !options?.abortSignal?.aborted) {
          lastError = new ProviderError(`Model ${model.modelId} timed out after ${strategy.timeout}ms`, {
            retryable: true,
            provider: model.provider,
          });
          continue;
        }
        if (err instanceof ProviderError && (err.statusCode === 401 || err.statusCode === 403)) {
          throw err;
        }
        lastError = err;
        continue;
      } finally {
        clearTimeout(timer);
        options?.abortSignal?.removeEventListener('abort', onParentAbort);
      }
    }

    if (lastError instanceof Error) throw lastError;
    throw new Error(`All models exhausted for use case "${useCase}"`);
  }

  private getProvider(config: DetectedModel): LLMProvider {
    const existing = this.providers.get(config.modelId);
    if (existing) return existing;

    const provider = createProvider(config as ProviderConfig);
    this.providers.set(config.modelId, provider);
    return provider;
  }
}

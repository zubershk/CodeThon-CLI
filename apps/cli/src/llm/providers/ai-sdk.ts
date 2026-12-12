import { generateText, streamText, type LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type { LLMProvider, LLMRequest, LLMResponse, ProviderConfig, ProviderType } from './index';

type Costs = { input: number; output: number };

const OPENAI_COSTS: Record<string, Costs> = {
  'gpt-4o': { input: 2.50, output: 10.00 },
  'gpt-4o-mini': { input: 0.15, output: 0.60 },
  'gpt-4-turbo': { input: 10.00, output: 30.00 },
  'gpt-4': { input: 30.00, output: 60.00 },
  'gpt-3.5-turbo': { input: 0.50, output: 1.50 },
  'o1-preview': { input: 15.00, output: 60.00 },
  'o1-mini': { input: 3.00, output: 12.00 },
};

const ANTHROPIC_COSTS: Record<string, Costs> = {
  'claude-3-5-sonnet-20241022': { input: 3.00, output: 15.00 },
  'claude-3-5-haiku-20241022': { input: 0.80, output: 4.00 },
  'claude-3-opus-20240229': { input: 15.00, output: 75.00 },
  'claude-3-sonnet-20240229': { input: 3.00, output: 15.00 },
  'claude-3-haiku-20240307': { input: 0.25, output: 1.25 },
};

const DEEPSEEK_COSTS: Record<string, Costs> = {
  'deepseek-chat': { input: 0.14, output: 0.28 },
  'deepseek-reasoner': { input: 0.55, output: 2.19 },
  'deepseek-coder': { input: 0.14, output: 0.28 },
};

const DEFAULT_MODELS: Record<ProviderType, string> = {
  openai: 'gpt-4o-mini',
  anthropic: 'claude-3-5-sonnet-20241022',
  groq: 'mixtral-8x7b-32768',
  deepseek: 'deepseek-chat',
  together: 'meta-llama/Llama-3.3-70B-Instruct-Turbo',
  nvidia: 'nvidia/llama-3.3-nemotron-super-49b-v1',
  ollama: 'neural-chat',
  'local-server': '',
};

const FALLBACK_COSTS: Record<ProviderType, Costs> = {
  openai: { input: 3, output: 6 },
  anthropic: { input: 3, output: 15 },
  groq: { input: 0, output: 0 },
  deepseek: { input: 0.14, output: 0.28 },
  together: { input: 0.10, output: 0.10 },
  nvidia: { input: 3, output: 6 },
  ollama: { input: 0, output: 0 },
  'local-server': { input: 0, output: 0 },
};

const DISPLAY_NAMES: Record<ProviderType, string> = {
  openai: 'OpenAI',
  anthropic: 'Anthropic',
  groq: 'Groq',
  deepseek: 'DeepSeek',
  together: 'Together',
  nvidia: 'NVIDIA',
  ollama: 'Ollama',
  'local-server': 'Local Server',
};

function envApiKey(provider: ProviderType, config: ProviderConfig): string {
  if (config.apiKey) return config.apiKey;
  switch (provider) {
    case 'openai': return process.env.OPENAI_API_KEY || '';
    case 'anthropic': return process.env.ANTHROPIC_API_KEY || '';
    case 'groq': return process.env.GROQ_API_KEY || '';
    case 'deepseek': return process.env.DEEPSEEK_API_KEY || '';
    case 'together': return process.env.TOGETHER_API_KEY || '';
    case 'nvidia': return process.env.NVIDIA_API_KEY || process.env.OPENAI_API_KEY || '';
    case 'ollama': return 'ollama';
    case 'local-server': return 'not-needed';
  }
}

function ollamaBaseUrl(config: ProviderConfig): string {
  let base = (config.baseURL || process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
  if (!base.endsWith('/v1')) base = `${base}/v1`;
  return base;
}

function resolveCosts(provider: ProviderType, modelId: string, config: ProviderConfig): Costs {
  const table = provider === 'openai' ? OPENAI_COSTS : provider === 'anthropic' ? ANTHROPIC_COSTS : provider === 'deepseek' ? DEEPSEEK_COSTS : undefined;
  return table?.[modelId] || config.costPer1MTokens || FALLBACK_COSTS[provider];
}

function wrapProviderError(error: unknown, displayName: string): Error {
  if (error instanceof Error && (error as { __codethonWrapped?: boolean }).__codethonWrapped) return error;
  const status = (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status;
  const message = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(status ? `${displayName} API error ${status}: ${message}` : message) as Error & { __codethonWrapped?: boolean };
  wrapped.__codethonWrapped = true;
  return wrapped;
}

/**
 * Single provider implementation backed by the Vercel AI SDK for every
 * supported provider type. OpenAI-compatible transports cover OpenAI
 * (chat completions), NVIDIA, Groq, DeepSeek, Together, Ollama and local
 * servers; Anthropic uses its first-party SDK provider.
 */
export class AiSdkProvider implements LLMProvider {
  readonly name: string;
  private readonly model: LanguageModel;
  private readonly modelId: string;
  private readonly displayName: string;
  private readonly defaultTemperature: number;
  private readonly defaultMaxTokens: number;
  private readonly costs: Costs;

  constructor(config: ProviderConfig) {
    this.name = config.provider;
    this.modelId = config.modelId || DEFAULT_MODELS[config.provider];
    this.displayName = config.displayName || DISPLAY_NAMES[config.provider];
    this.defaultTemperature = config.temperature ?? 0.3;
    this.defaultMaxTokens = config.maxTokens ?? 4096;
    this.costs = resolveCosts(config.provider, this.modelId, config);
    this.model = this.resolveModel(config);
  }

  private resolveModel(config: ProviderConfig): LanguageModel {
    const apiKey = envApiKey(config.provider, config);
    switch (config.provider) {
      case 'openai': {
        const provider = createOpenAI({ apiKey, baseURL: config.baseURL || 'https://api.openai.com/v1' });
        return provider.chat(this.modelId);
      }
      case 'anthropic': {
        const provider = createAnthropic({ apiKey, ...(config.baseURL ? { baseURL: config.baseURL } : {}) });
        return provider(this.modelId);
      }
      case 'groq':
        return createOpenAICompatible({ name: 'groq', baseURL: 'https://api.groq.com/openai/v1', apiKey })(this.modelId);
      case 'deepseek':
        return createOpenAICompatible({ name: 'deepseek', baseURL: config.baseURL || 'https://api.deepseek.com/v1', apiKey })(this.modelId);
      case 'together':
        return createOpenAICompatible({ name: 'together', baseURL: 'https://api.together.xyz/v1', apiKey })(this.modelId);
      case 'nvidia':
        return createOpenAICompatible({ name: 'nvidia', baseURL: config.baseURL || 'https://integrate.api.nvidia.com/v1', apiKey })(this.modelId);
      case 'ollama':
        return createOpenAICompatible({ name: 'ollama', baseURL: ollamaBaseUrl(config), apiKey })(this.modelId);
      case 'local-server':
        return createOpenAICompatible({
          name: 'local-server',
          baseURL: config.baseURL || process.env.LOCAL_LLM_URL || 'http://localhost:1234/v1',
          apiKey,
        })(this.modelId);
      default:
        throw new Error(`Unknown provider: ${config.provider}`);
    }
  }

  private toModelMessages(request: LLMRequest) {
    return request.messages.map(m => ({ role: m.role, content: m.content }));
  }

  async generate(request: LLMRequest): Promise<LLMResponse> {
    try {
      const result = await generateText({
        model: this.model,
        messages: this.toModelMessages(request),
        temperature: request.temperature ?? this.defaultTemperature,
        maxOutputTokens: request.maxTokens ?? this.defaultMaxTokens,
      });
      const usage = result.usage;
      return {
        content: result.text,
        usage: usage ? {
          promptTokens: usage.inputTokens ?? 0,
          completionTokens: usage.outputTokens ?? 0,
          totalTokens: usage.totalTokens ?? ((usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)),
        } : undefined,
      };
    } catch (error) {
      throw wrapProviderError(error, this.displayName);
    }
  }

  async *stream(request: LLMRequest): AsyncIterable<string> {
    try {
      const result = streamText({
        model: this.model,
        messages: this.toModelMessages(request),
        temperature: request.temperature ?? this.defaultTemperature,
        maxOutputTokens: request.maxTokens ?? this.defaultMaxTokens,
      });
      for await (const part of result.textStream) {
        if (part) yield part;
      }
    } catch (error) {
      throw wrapProviderError(error, this.displayName);
    }
  }

  countTokens(text: string): number {
    return this.name === 'anthropic' ? Math.ceil(text.length / 3.5) : Math.ceil(text.length / 4);
  }

  getCost(inputTokens: number, outputTokens: number): number {
    return (inputTokens * this.costs.input + outputTokens * this.costs.output) / 1_000_000;
  }
}

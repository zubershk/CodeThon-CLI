import { generateObject, generateText, jsonSchema, streamText, tool, type LanguageModel } from 'ai';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import type {
  LLMMessage,
  LLMProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamEvent,
  ProviderConfig,
  ProviderType,
  StructuredRequest,
  StructuredResponse,
  ToolCallInfo,
} from './index';
import { ProviderError, isAbortError } from './errors';
import {
  FALLBACK_PRICING,
  getDefaultModelId,
  getModelInfo,
  modelSupportsImages,
  resolveModelInfo,
  splitModelVariant,
  validateModelVariant,
} from '../model-registry';
import { MAX_IMAGE_BYTES, base64DecodedBytes, imageDegradationNote, type MessageImagePart } from './index';

type Costs = { input: number; output: number };

/**
 * Split system messages out of the conversation (#316): AI SDK 7
 * rejects them inside `messages`/`prompt` and wants the `instructions`
 * option instead. Multiple system messages join with a blank line;
 * everything else keeps its order.
 */
export function splitSystemMessages(messages: LLMMessage[]): { instructions?: string; messages: LLMMessage[] } {
  const system = messages.filter((m) => m.role === 'system' && m.content.trim().length > 0).map((m) => m.content);
  const rest = messages.filter((m) => m.role !== 'system');
  return { ...(system.length > 0 ? { instructions: system.join('\n\n') } : {}), messages: rest };
}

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
    case 'openai':
      return process.env.OPENAI_API_KEY || '';
    case 'anthropic':
      return process.env.ANTHROPIC_API_KEY || '';
    case 'groq':
      return process.env.GROQ_API_KEY || '';
    case 'deepseek':
      return process.env.DEEPSEEK_API_KEY || '';
    case 'together':
      return process.env.TOGETHER_API_KEY || '';
    case 'nvidia':
      return process.env.NVIDIA_API_KEY || process.env.OPENAI_API_KEY || '';
    case 'ollama':
      return 'ollama';
    case 'local-server':
      return 'not-needed';
  }
}

function ollamaBaseUrl(config: ProviderConfig): string {
  let base = (config.baseURL || process.env.OLLAMA_HOST || 'http://localhost:11434').replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) base = `http://${base}`;
  if (!base.endsWith('/v1')) base = `${base}/v1`;
  return base;
}

function resolveCosts(provider: ProviderType, modelId: string, config: ProviderConfig): Costs {
  // Registry pricing for known models; explicit per-config pricing
  // next; registry fallback pricing for custom models (#121).
  return getModelInfo(provider, modelId)?.pricing || config.costPer1MTokens || FALLBACK_PRICING[provider];
}

const PROVIDER_DEFAULT_BASE_URLS: Partial<Record<ProviderType, string>> = {
  openai: 'https://api.openai.com/v1',
  groq: 'https://api.groq.com/openai/v1',
  deepseek: 'https://api.deepseek.com/v1',
  together: 'https://api.together.xyz/v1',
  nvidia: 'https://integrate.api.nvidia.com/v1',
};

/**
 * Effective endpoint per provider (#121): user-configured `baseURL`
 * (from LLMConfig/env) wins for every OpenAI-compatible branch —
 * Groq/Together previously hard-coded their URLs. Anthropic keeps its
 * conditional spread in resolveModel (SDK default when unset).
 */
export function providerBaseUrl(provider: ProviderType, config: ProviderConfig): string {
  const custom = config.baseURL?.trim();
  switch (provider) {
    case 'ollama':
      return ollamaBaseUrl(config);
    case 'local-server':
      return custom || process.env.LOCAL_LLM_URL || 'http://localhost:1234/v1';
    default:
      return custom || PROVIDER_DEFAULT_BASE_URLS[provider] || '';
  }
}

function toProviderError(error: unknown, displayName: string): Error {
  if (isAbortError(error)) return error as Error;
  if (error instanceof ProviderError) return error;
  const status =
    (error as { statusCode?: number; status?: number })?.statusCode ?? (error as { status?: number })?.status;
  const headers = (error as { responseHeaders?: Record<string, string> })?.responseHeaders;
  const message = error instanceof Error ? error.message : String(error);
  return new ProviderError(status ? `${displayName} API error ${status}: ${message}` : message, {
    statusCode: status,
    retryAfterMs: ProviderError.parseRetryAfterMs(headers, message),
    provider: displayName,
    cause: error,
  });
}

type VariantProviderOptions = {
  openai?: { reasoningEffort: string };
  nvidia?: { reasoningEffort: string };
};

type ProviderOptions = {
  anthropic?: { cacheControl: { type: 'ephemeral' } };
  openai?: { reasoningEffort: string };
  nvidia?: {
    reasoningEffort?: string;
    chat_template_kwargs: { enable_thinking: boolean; force_nonempty_content: boolean };
  };
};

/**
 * Variant → providerOptions mapping (#165). `@ai-sdk/openai-compatible`
 * resolves reasoning effort from namespaces including the provider name
 * (`nvidia` for `createOpenAICompatible({ name: 'nvidia' })`), so OpenAI
 * uses `openai` and NVIDIA uses `nvidia`; other providers return
 * undefined and callers surface `variantApplied=false` honestly.
 */
export function variantProviderOptions(
  providerType: ProviderType,
  variant: string | undefined,
): VariantProviderOptions | undefined {
  if (!variant) return undefined;
  if (providerType === 'openai') return { openai: { reasoningEffort: variant } };
  if (providerType === 'nvidia') return { nvidia: { reasoningEffort: variant } };
  return undefined;
}

/**
 * NVIDIA Nemotron 3 Ultra model card: when calling chat completions with
 * tools, `chat_template_kwargs` must contain `enable_thinking: true` and
 * `force_nonempty_content: true` to parse reasoning and tool calls correctly.
 * Unknown keys in `providerOptions.nvidia` pass through to the request body.
 */
function nvidiaToolOptions(): { nvidia: NonNullable<ProviderOptions['nvidia']> } {
  return { nvidia: { chat_template_kwargs: { enable_thinking: true, force_nonempty_content: true } } };
}

/** Merge cache + NVIDIA tool + variant provider options; undefined when none apply (#165). */
export function mergedProviderOptions(
  providerType: ProviderType,
  promptCacheEnabled: boolean,
  variant?: string,
): ProviderOptions | undefined {
  const anthropic = anthropicCacheProviderOptions(providerType, promptCacheEnabled);
  const variantOpts = variantProviderOptions(providerType, variant);
  const nvidiaOpts = providerType === 'nvidia' ? nvidiaToolOptions() : undefined;
  if (!anthropic && !variantOpts && !nvidiaOpts) return undefined;
  const nvidia: ProviderOptions['nvidia'] =
    nvidiaOpts && variantOpts?.nvidia ? { ...nvidiaOpts.nvidia, ...variantOpts.nvidia } : nvidiaOpts?.nvidia;
  return {
    ...(anthropic ? { anthropic: anthropic.anthropic } : {}),
    ...(variantOpts?.openai ? { openai: variantOpts.openai } : {}),
    ...(nvidia ? { nvidia } : {}),
  };
}

/**
 * Anthropic prompt-cache breakpoints (#79, decision: implement).
 * Evidence: @ai-sdk/anthropic 4.0.120 exposes call-level
 * `cacheControl: { type: 'ephemeral', ttl?: '5m'|'1h' }` in
 * AnthropicLanguageModelOptions, which the SDK applies to system/tools/
 * last message. Scoped to the first-party anthropic provider (proxies
 * with anthropic cache format are a documented follow-up) and opt-out
 * via CODETHON_PROMPT_CACHE=0.
 */
export function anthropicCacheProviderOptions(
  providerType: ProviderType,
  enabled: boolean,
): { anthropic: { cacheControl: { type: 'ephemeral' } } } | undefined {
  return enabled && providerType === 'anthropic' ? { anthropic: { cacheControl: { type: 'ephemeral' } } } : undefined;
}

function mapUsage(
  usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined,
): LLMResponse['usage'] {
  if (!usage) return undefined;
  const promptTokens = usage.inputTokens ?? 0;
  const completionTokens = usage.outputTokens ?? 0;
  return { promptTokens, completionTokens, totalTokens: usage.totalTokens ?? promptTokens + completionTokens };
}

/**
 * Single provider implementation backed by the Vercel AI SDK for every
 * supported provider type. OpenAI-compatible transports cover OpenAI
 * (chat completions), NVIDIA, Groq, DeepSeek, Together, Ollama and local
 * servers; Anthropic uses its first-party SDK provider.
 */
export class AiSdkProvider implements LLMProvider {
  readonly name: string;
  readonly supportsTools: boolean;
  readonly supportsStructuredOutputs: boolean;
  /** Native image parts for this model (#168); false degrades images to explicit notes. */
  readonly supportsImages: boolean;
  /** Reasoning-effort variant (#165), when set via `#variant` suffix or config. */
  readonly variant?: string;
  /** Whether the variant actually maps to provider options for this provider. */
  readonly variantApplied: boolean;
  private readonly model: LanguageModel;
  private readonly modelId: string;
  private readonly displayName: string;
  private readonly defaultTemperature: number;
  private readonly defaultMaxTokens: number;
  private readonly costs: Costs;
  private readonly providerType: ProviderType;
  private readonly promptCacheEnabled: boolean;

  constructor(config: ProviderConfig) {
    this.name = config.provider;
    // Variant suffix (#165): `model#variant` splits here so every
    // downstream modelId lookup sees the clean id; explicit
    // config.variant wins over the suffix.
    const split = splitModelVariant(config.modelId || getDefaultModelId(config.provider));
    this.modelId = split.modelId;
    this.variant = config.variant ?? split.variant;
    const variantError = validateModelVariant(config.provider, this.modelId, this.variant);
    if (variantError) throw new Error(variantError);
    this.variantApplied = variantProviderOptions(config.provider, this.variant) !== undefined;
    // resolveModelInfo (#121): exact registry hit, else capability
    // fallback for custom models instead of silent false defaults.
    const info = resolveModelInfo(config.provider, this.modelId);
    this.supportsTools = info.supportsTools;
    this.supportsStructuredOutputs = info.supportsStructuredOutputs ?? false;
    this.supportsImages = modelSupportsImages(config.provider, this.modelId);
    this.displayName = config.displayName || DISPLAY_NAMES[config.provider];
    this.defaultTemperature = config.temperature ?? 0.3;
    this.defaultMaxTokens = config.maxTokens ?? 4096;
    this.costs = resolveCosts(config.provider, this.modelId, config);
    this.providerType = config.provider;
    this.promptCacheEnabled = process.env.CODETHON_PROMPT_CACHE !== '0';
    this.model = this.resolveModel(config);
  }

  private resolveModel(config: ProviderConfig): LanguageModel {
    const apiKey = envApiKey(config.provider, config);
    switch (config.provider) {
      case 'openai': {
        const provider = createOpenAI({ apiKey, baseURL: providerBaseUrl('openai', config) });
        return provider.chat(this.modelId);
      }
      case 'anthropic': {
        const provider = createAnthropic({ apiKey, ...(config.baseURL ? { baseURL: config.baseURL } : {}) });
        return provider(this.modelId);
      }
      case 'groq':
        return createOpenAICompatible({ name: 'groq', baseURL: providerBaseUrl('groq', config), apiKey })(this.modelId);
      case 'deepseek':
        return createOpenAICompatible({ name: 'deepseek', baseURL: providerBaseUrl('deepseek', config), apiKey })(
          this.modelId,
        );
      case 'together':
        return createOpenAICompatible({ name: 'together', baseURL: providerBaseUrl('together', config), apiKey })(
          this.modelId,
        );
      case 'nvidia':
        return createOpenAICompatible({ name: 'nvidia', baseURL: providerBaseUrl('nvidia', config), apiKey })(
          this.modelId,
        );
      case 'ollama':
        return createOpenAICompatible({ name: 'ollama', baseURL: providerBaseUrl('ollama', config), apiKey })(
          this.modelId,
        );
      case 'local-server':
        return createOpenAICompatible({
          name: 'local-server',
          baseURL: providerBaseUrl('local-server', config),
          apiKey,
        })(this.modelId);
      default:
        throw new Error(`Unknown provider: ${config.provider}`);
    }
  }

  private toModelMessages(request: LLMRequest): any[] {
    return request.messages.map((m) => {
      if (m.role === 'tool') {
        // Media reads (#200): tool-attached images become native content
        // parts on vision models; explicit degradation note otherwise.
        if (m.images?.length) {
          if (!this.supportsImages) {
            return {
              role: 'tool',
              content: [
                {
                  type: 'tool-result',
                  toolCallId: m.toolCallId || '',
                  toolName: m.toolName || '',
                  output: {
                    type: 'text',
                    value: `${m.content}\n${imageDegradationNote(m.images, `model ${this.modelId} does not support image input`)}`,
                  },
                },
              ],
            };
          }
          const parts: any[] = [];
          if (m.content) parts.push({ type: 'text', text: m.content });
          for (const img of m.images) parts.push(...this.imagePart(img));
          return {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: m.toolCallId || '',
                toolName: m.toolName || '',
                output: { type: 'content', value: parts },
              },
            ],
          };
        }
        return {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: m.toolCallId || '',
              toolName: m.toolName || '',
              output: { type: 'text', value: m.content },
            },
          ],
        };
      }
      if (m.role === 'assistant' && m.toolCalls?.length) {
        return {
          role: 'assistant',
          content: [
            ...(m.content ? [{ type: 'text', text: m.content }] : []),
            ...m.toolCalls.map((tc) => ({
              type: 'tool-call',
              toolCallId: tc.toolCallId,
              toolName: tc.toolName,
              input: tc.input,
            })),
          ],
        };
      }
      if (m.images?.length) {
        const parts: any[] = [];
        if (m.content) parts.push({ type: 'text', text: m.content });
        if (!this.supportsImages) {
          parts.push({
            type: 'text',
            text: imageDegradationNote(m.images, `model ${this.modelId} does not support image input`),
          });
        } else {
          for (const img of m.images) parts.push(...this.imagePart(img));
        }
        return { role: m.role, content: parts };
      }
      return { role: m.role, content: m.content };
    });
  }

  /** One AI-SDK content part per attached image (#168), degrading explicitly per part. */
  private imagePart(img: MessageImagePart): any[] {
    if (img.data) {
      if (base64DecodedBytes(img.data) > MAX_IMAGE_BYTES) {
        return [
          {
            type: 'text',
            text: imageDegradationNote([img], `embedded image exceeds the ${MAX_IMAGE_BYTES} byte cap`),
          },
        ];
      }
      return [{ type: 'image', image: img.data, ...(img.mediaType ? { mediaType: img.mediaType } : {}) }];
    }
    if (img.url) {
      if (this.providerType === 'anthropic' && !img.url.startsWith('data:')) {
        return [
          {
            type: 'text',
            text: imageDegradationNote([img], 'remote URL images are not sent to Anthropic; send base64 data'),
          },
        ];
      }
      if (/^(https?:\/\/|data:)/i.test(img.url)) {
        return [{ type: 'image', image: img.url, ...(img.mediaType ? { mediaType: img.mediaType } : {}) }];
      }
      return [{ type: 'text', text: imageDegradationNote([img], 'unsupported image URI scheme') }];
    }
    return [{ type: 'text', text: imageDegradationNote([img], 'malformed image part (no data or url)') }];
  }

  private toAiSdkTools(request: LLMRequest) {
    if (!request.tools?.length) return undefined;
    return Object.fromEntries(
      request.tools.map((def) => [
        def.name,
        tool({ description: def.description, inputSchema: jsonSchema(def.parameters as any) }),
      ]),
    );
  }

  private toAiSdkToolChoice(request: LLMRequest) {
    if (!request.toolChoice) return undefined;
    if (typeof request.toolChoice === 'string') return request.toolChoice;
    return { type: 'tool', toolName: request.toolChoice.toolName } as const;
  }

  async generate(request: LLMRequest): Promise<LLMResponse> {
    try {
      const { instructions, messages } = splitSystemMessages(request.messages);
      const result = await generateText({
        model: this.model,
        ...(instructions ? { instructions } : {}),
        messages: this.toModelMessages({ ...request, messages }),
        temperature: request.temperature ?? this.defaultTemperature,
        maxOutputTokens: request.maxTokens ?? this.defaultMaxTokens,
        tools: this.toAiSdkTools(request),
        toolChoice: this.toAiSdkToolChoice(request),
        abortSignal: request.abortSignal,
        providerOptions: mergedProviderOptions(this.providerType, this.promptCacheEnabled, this.variant),
      });
      const toolCalls: ToolCallInfo[] = (result.toolCalls ?? []).map((tc) => ({
        toolCallId: tc.toolCallId,
        toolName: tc.toolName,
        input: tc.input,
      }));
      return {
        content: result.text,
        usage: mapUsage(result.usage),
        toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
        finishReason: result.finishReason,
      };
    } catch (error) {
      throw toProviderError(error, this.displayName);
    }
  }

  async generateObject<T = unknown>(request: StructuredRequest): Promise<StructuredResponse<T>> {
    try {
      const result = await generateObject({
        model: this.model,
        messages: this.toModelMessages(request),
        schema: jsonSchema(request.schema as any),
        schemaName: request.schemaName,
        temperature: request.temperature ?? this.defaultTemperature,
        maxOutputTokens: request.maxTokens ?? this.defaultMaxTokens,
        abortSignal: request.abortSignal,
        providerOptions: mergedProviderOptions(this.providerType, this.promptCacheEnabled, this.variant),
      });
      return {
        object: result.object as T,
        text: (result as { text?: string }).text ?? JSON.stringify(result.object),
        usage: mapUsage(result.usage),
      };
    } catch (error) {
      throw toProviderError(error, this.displayName);
    }
  }

  async *streamEvents(request: LLMRequest): AsyncIterable<LLMStreamEvent> {
    try {
      const { instructions, messages } = splitSystemMessages(request.messages);
      const result = streamText({
        model: this.model,
        ...(instructions ? { instructions } : {}),
        messages: this.toModelMessages({ ...request, messages }),
        temperature: request.temperature ?? this.defaultTemperature,
        maxOutputTokens: request.maxTokens ?? this.defaultMaxTokens,
        tools: this.toAiSdkTools(request),
        toolChoice: this.toAiSdkToolChoice(request),
        abortSignal: request.abortSignal,
        providerOptions: mergedProviderOptions(this.providerType, this.promptCacheEnabled, this.variant),
      });
      for await (const part of result.fullStream) {
        switch (part.type) {
          case 'text-delta':
            if (part.text) yield { type: 'text', text: part.text };
            break;
          case 'tool-call':
            yield { type: 'tool-call', toolCallId: part.toolCallId, toolName: part.toolName, input: part.input };
            break;
          case 'finish':
            yield { type: 'finish', finishReason: part.finishReason, usage: mapUsage(part.totalUsage) };
            break;
          case 'error':
            yield { type: 'error', error: toProviderError(part.error, this.displayName) };
            return;
        }
      }
    } catch (error) {
      if (isAbortError(error)) throw error;
      yield { type: 'error', error: toProviderError(error, this.displayName) };
    }
  }

  async *stream(request: LLMRequest): AsyncIterable<string> {
    for await (const event of this.streamEvents(request)) {
      if (event.type === 'text') yield event.text;
      else if (event.type === 'error') throw event.error;
    }
  }

  countTokens(text: string): number {
    return this.name === 'anthropic' ? Math.ceil(text.length / 3.5) : Math.ceil(text.length / 4);
  }

  getCost(inputTokens: number, outputTokens: number): number {
    return (inputTokens * this.costs.input + outputTokens * this.costs.output) / 1_000_000;
  }
}

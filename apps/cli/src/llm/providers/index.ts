import { AiSdkProvider } from './ai-sdk';

export interface ToolCallInfo {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

/**
 * An image attached to a user turn (#168). Exactly one of `data`
 * (raw base64, no data-URL prefix) or `url` (http(s) or data URI the
 * provider fetches/accepts) is set. Kept separate from `content` so
 * text stays the default representation everywhere (checkpoints,
 * compaction, transcripts) and images degrade explicitly — never
 * silently — when a model/path cannot carry them.
 */
export interface MessageImagePart {
  mediaType?: string;
  data?: string;
  url?: string;
}

/** Per-image decoded-size cap enforced at ingestion (#168). */
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
/** Total decoded image bytes allowed per turn (#168). */
export const MAX_TOTAL_IMAGE_BYTES = 10 * 1024 * 1024;
/** Max image parts per turn (#168). */
export const MAX_IMAGES_PER_TURN = 4;

/** Approximate decoded byte length of a base64 string (padding-aware). */
export function base64DecodedBytes(data: string): number {
  const clean = data.replace(/\s/g, '');
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

/** Explicit text substituted for images a model/path cannot carry (#168) — never silent. */
export function imageDegradationNote(images: MessageImagePart[], reason: string): string {
  const kinds = images
    .map((i) => (i.data ? `embedded ${i.mediaType || 'image'}` : i.url ? 'remote image' : 'malformed image'))
    .join(', ');
  return `[image content omitted: ${images.length} image(s) (${kinds}) — ${reason}]`;
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** Image parts attached to this turn (#168); user turns only in practice. */
  images?: MessageImagePart[];
  /** Assistant tool calls that produced this message (canonical form). */
  toolCalls?: ToolCallInfo[];
  /** For role:'tool' — the call this result answers. */
  toolCallId?: string;
  toolName?: string;
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export type ToolChoice = 'auto' | 'none' | 'required' | { type: 'tool'; toolName: string };

export interface LLMRequest {
  messages: LLMMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  abortSignal?: AbortSignal;
}

export interface LLMUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export interface LLMResponse {
  content: string;
  usage?: LLMUsage;
  toolCalls?: ToolCallInfo[];
  finishReason?: string;
}

export interface StructuredRequest extends LLMRequest {
  schema: Record<string, unknown>;
  schemaName?: string;
}

export interface StructuredResponse<T = unknown> {
  object: T;
  text: string;
  usage?: LLMUsage;
}

export type LLMStreamEvent =
  | { type: 'text'; text: string }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown }
  | { type: 'finish'; finishReason: string; usage?: LLMUsage }
  | { type: 'error'; error: Error };

export interface LLMProvider {
  name: string;
  supportsTools?: boolean;
  supportsStructuredOutputs?: boolean;
  /** Whether this provider/model accepts image parts natively (#168). */
  supportsImages?: boolean;
  generate(request: LLMRequest): Promise<LLMResponse>;
  stream?(request: LLMRequest): AsyncIterable<string>;
  streamEvents?(request: LLMRequest): AsyncIterable<LLMStreamEvent>;
  generateObject?<T = unknown>(request: StructuredRequest): Promise<StructuredResponse<T>>;
  countTokens(text: string): number;
  getCost(inputTokens: number, outputTokens: number): number;
}

export { ProviderError, isAbortError } from './errors';

export type ProviderType =
  'openai' | 'anthropic' | 'groq' | 'deepseek' | 'together' | 'ollama' | 'local-server' | 'nvidia';

export interface ProviderConfig {
  provider: ProviderType;
  /** May carry a `#variant` suffix; the provider splits/validates it (#165). */
  modelId: string;
  apiKey?: string;
  baseURL?: string;
  variant?: string;
  temperature?: number;
  maxTokens?: number;
  costPer1MTokens?: { input: number; output: number };
  displayName?: string;
}

export function createProvider(config: ProviderConfig): LLMProvider {
  return new AiSdkProvider(config);
}

export { AiSdkProvider } from './ai-sdk';

import { AiSdkProvider } from './ai-sdk';

export interface ToolCallInfo {
  toolCallId: string;
  toolName: string;
  input: unknown;
}

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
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

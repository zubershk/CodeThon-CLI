import { AiSdkProvider } from './ai-sdk';

export interface LLMMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface LLMRequest {
  messages: LLMMessage[];
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
}

export interface LLMResponse {
  content: string;
  usage?: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
}

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LLMProvider {
  name: string;
  generate(request: LLMRequest): Promise<LLMResponse>;
  stream?(request: LLMRequest): AsyncIterable<string>;
  countTokens(text: string): number;
  getCost(inputTokens: number, outputTokens: number): number;
}

export type ProviderType =
  | 'openai'
  | 'anthropic'
  | 'groq'
  | 'deepseek'
  | 'together'
  | 'ollama'
  | 'local-server'
  | 'nvidia';

export interface ProviderConfig {
  provider: ProviderType;
  modelId: string;
  apiKey?: string;
  baseURL?: string;
  temperature?: number;
  maxTokens?: number;
  costPer1MTokens?: { input: number; output: number };
  displayName?: string;
}

export function createProvider(config: ProviderConfig): LLMProvider {
  return new AiSdkProvider(config);
}

export { AiSdkProvider } from './ai-sdk';

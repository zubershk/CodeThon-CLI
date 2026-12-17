import { estimateTokens } from '../llm/token-counter';
import { getDefaultModelId, getModelInfo } from '../llm/model-registry';
import type { LLMMessage, LLMUsage, ProviderType } from '../llm/providers/index';

/**
 * Model-aware context budgets (P2, issue #74).
 *
 * One place answers "how big is the active model's window, how much of
 * it can the prompt use, and does this conversation need compaction
 * before the next provider call?" — replacing the old hardcoded
 * thresholds (20 messages / 8000 chars in JobLoop, literal 128000
 * denominators in the execution-context snapshot and TUI state).
 *
 * Window resolution: the P1 model registry is the source of truth.
 * Unknown models fall back to an explicit, configurable window
 * (constructor/env override, default 32768) flagged `source:'fallback'`
 * so callers can warn — never a silent 128k assumption.
 *
 * Estimation: the shared chars-based `estimateTokens` from
 * llm/token-counter, plus a small per-message framing allowance. When
 * the provider has reported a real prompt-token count, the estimate is
 * the max of the char estimate and that report (conservative: the
 * conversation has usually grown since the report). `noteCompaction`
 * clears the reported figure after a compaction pass.
 */

export const DEFAULT_FALLBACK_CONTEXT_WINDOW = 32768;

/** Env override for the fallback window (positive integer tokens). */
export const CONTEXT_WINDOW_ENV = 'CODETHON_CONTEXT_WINDOW';

const MESSAGE_FRAMING_TOKENS = 4;

export interface ModelWindow {
  contextWindow: number;
  maxOutputTokens: number;
  source: 'registry' | 'fallback';
}

function parsePositiveInt(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function resolveModelWindow(provider: ProviderType, modelId: string, fallbackWindow?: number): ModelWindow {
  const info = getModelInfo(provider, modelId);
  if (info) {
    return { contextWindow: info.contextWindow, maxOutputTokens: info.maxOutputTokens, source: 'registry' };
  }
  return {
    contextWindow:
      fallbackWindow ?? parsePositiveInt(process.env[CONTEXT_WINDOW_ENV]) ?? DEFAULT_FALLBACK_CONTEXT_WINDOW,
    maxOutputTokens: 4096,
    source: 'fallback',
  };
}

/** Flat per-image allowance in estimates (#168): provider billing varies, this only guards context budgets. */
export const IMAGE_TOKEN_ESTIMATE = 1000;

/** Estimated tokens for a message list (shared chars estimator + framing + per-image allowance). */
export function estimateMessagesTokens(messages: readonly { content: string; images?: readonly unknown[] }[]): number {
  return messages.reduce(
    (sum, m) =>
      sum + estimateTokens(m.content) + MESSAGE_FRAMING_TOKENS + (m.images?.length ?? 0) * IMAGE_TOKEN_ESTIMATE,
    0,
  );
}

export interface ContextManagerOptions {
  provider: ProviderType;
  modelId: string;
  fallbackWindow?: number;
  /** Tokens to reserve for the response; defaults to the model's max output. */
  outputReserveTokens?: number;
}

export class ContextManager {
  readonly provider: ProviderType;
  readonly modelId: string;
  readonly window: ModelWindow;
  readonly outputReserveTokens: number;
  private lastReportedPromptTokens: number | null = null;

  constructor(options: ContextManagerOptions) {
    this.provider = options.provider;
    this.modelId = options.modelId || getDefaultModelId(options.provider);
    this.window = resolveModelWindow(this.provider, this.modelId, options.fallbackWindow);
    this.outputReserveTokens = options.outputReserveTokens ?? this.window.maxOutputTokens;
  }

  get usingFallbackWindow(): boolean {
    return this.window.source === 'fallback';
  }

  /** Prompt budget: window minus the response reserve, never negative. */
  usablePromptTokens(): number {
    return Math.max(0, this.window.contextWindow - this.outputReserveTokens);
  }

  estimatePromptTokens(messages: readonly LLMMessage[]): number {
    const estimated = estimateMessagesTokens(messages);
    return this.lastReportedPromptTokens === null ? estimated : Math.max(estimated, this.lastReportedPromptTokens);
  }

  needsCompaction(messages: readonly LLMMessage[]): boolean {
    return this.estimatePromptTokens(messages) > this.usablePromptTokens();
  }

  /** Record a provider-reported prompt size from a completed turn. */
  noteReportedUsage(usage: LLMUsage): void {
    this.lastReportedPromptTokens = usage.promptTokens;
  }

  /** Clear the reported figure after compaction shrinks the conversation. */
  noteCompaction(): void {
    this.lastReportedPromptTokens = null;
  }

  contextPercent(estimatedTokens: number): number {
    if (this.window.contextWindow <= 0) return 0;
    return Math.min(100, Math.round((estimatedTokens / this.window.contextWindow) * 100));
  }
}

import { createProvider } from '@codethon/llm-client';
import type { LLMProvider, LLMMessage } from '@codethon/llm-client';
import type { AgentOutput } from '@codethon/shared-types';
import { getLLMConfig, validateProviderConfig } from '../utils/config';
import { friendlyAgentError, isAuthError } from '../utils/api-error';
import { SYSTEM_PROMPT } from '../prompts';
import { ContextBuilder } from '../cil/context-builder';
import { ToolExecutor } from '../cil/tools';
import { loadProjectPlugins } from '../cil/plugins';
import { createDefaultApprovalPort } from '../utils/approval-rules';

export class BaseAgentError extends Error {
  constructor(
    msg: string,
    public readonly cause?: unknown,
  ) {
    super(msg);
    this.name = 'BaseAgentError';
  }
}

function wrapProviderError(e: unknown): never {
  if (isAuthError(e)) {
    throw new BaseAgentError(friendlyAgentError(e), e);
  }
  throw new BaseAgentError(
    `AI service error: ${e instanceof Error ? e.message : String(e)}\n\n  Run /doctor inside ct, or ct doctor from your shell to check system diagnostics.`,
    e,
  );
}

export class BaseAgent {
  protected provider: LLMProvider | null = null;
  protected systemPrompt: string;
  protected contextBuilder: ContextBuilder;
  protected toolExecutor: ToolExecutor | null = null;

  // `useTools` is deprecated and ignored: tool execution belongs to the
  // JobLoop runtime (native or text-shim), not persona agents. Kept in the
  // signature for call-site compatibility.
  constructor(agentPrompt: string, _useTools = false) {
    const config = getLLMConfig();
    try {
      this.provider = createProvider(config);
    } catch {
      // provider creation will fail at runtime when used
    }
    this.systemPrompt = `${SYSTEM_PROMPT}\n\n${agentPrompt}`;
    this.contextBuilder = new ContextBuilder();
  }

  setProjectRoot(root: string, ask = false): void {
    this.toolExecutor = new ToolExecutor(root, ask, false, createDefaultApprovalPort(root));
    // #288: plugins load async; applied once resolved.
    void loadProjectPlugins(root).then((plugins) => {
      this.toolExecutor?.setPlugins(plugins);
    });
  }

  getToolExecutor(): ToolExecutor | null {
    return this.toolExecutor;
  }

  private ensureProvider(): LLMProvider {
    const check = validateProviderConfig();
    if (!check.ok) throw new BaseAgentError(`\u26A0  ${check.message}`, undefined as any);
    if (this.provider) return this.provider;
    const config = getLLMConfig();
    this.provider = createProvider(config);
    return this.provider;
  }

  async run(command: string, userInput?: string): Promise<AgentOutput> {
    const context = this.contextBuilder.buildContext(command, userInput);
    const messages: LLMMessage[] = [
      { role: 'system', content: this.systemPrompt },
      { role: 'user', content: context },
    ];

    let provider: LLMProvider;
    try {
      provider = this.ensureProvider();
    } catch (e) {
      wrapProviderError(e);
    }

    try {
      const response = await provider.generate({ messages });
      await this.onComplete(response.content);
      return {
        summary: this.extractSummary(response.content),
        details: response.content,
        data: { raw: response.content },
      };
    } catch (e) {
      wrapProviderError(e);
    }
  }

  async runStream(command: string, onToken: (token: string) => void, userInput?: string): Promise<string> {
    const context = this.contextBuilder.buildContext(command, userInput);
    const messages: LLMMessage[] = [
      { role: 'system', content: this.systemPrompt },
      { role: 'user', content: context },
    ];

    let provider: LLMProvider;
    try {
      provider = this.ensureProvider();
    } catch (e) {
      wrapProviderError(e);
    }

    try {
      if (provider.stream) {
        let full = '';
        for await (const token of provider.stream({ messages })) {
          full += token;
          onToken(token);
        }
        await this.onComplete(full);
        return full;
      }

      const response = await provider.generate({ messages });
      onToken(response.content);
      await this.onComplete(response.content);
      return response.content;
    } catch (e) {
      wrapProviderError(e);
    }
  }

  /** Post-generation persistence hook. Subclasses override to save structured output (roadmap/architecture) regardless of run() vs runStream(). */
  protected async onComplete(_response: string): Promise<void> {}

  protected extractSummary(content: string): string {
    const lines = content.split('\n').filter((l) => l.trim());
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith('## ')) return trimmed.replace('## ', '');
      if (trimmed.startsWith('# ')) return trimmed.replace('# ', '');
      if (
        trimmed.length > 10 &&
        !trimmed.startsWith('-') &&
        !trimmed.startsWith('```') &&
        !trimmed.startsWith('TOOL_')
      ) {
        return trimmed.slice(0, 100);
      }
    }
    return content.slice(0, 100);
  }
}

import { createProvider } from '../llm/index';
import type { SessionStore } from './session-store';
import { getLLMConfig, validateProviderConfig } from '../utils/config';

/**
 * Auto-generated session titles (#148): a hidden, tool-denied
 * maintenance generation — one tiny provider call (maxTokens 32,
 * temperature 0) after the first exchange completes, persisted via
 * the session store's meta update. Silent no-op when no provider is
 * configured, when a title already exists (unless forced), or on any
 * failure. Never throws; never blocks the caller (fire-and-forget at
 * call sites). In-flight generations are deduped per session.
 */

export interface AutoTitleOptions {
  /** Overwrite even when a title exists. */
  force?: boolean;
  /** Overwrite only when the current title equals this placeholder. */
  forceTitleIfEquals?: string;
  /** Injectable generator for tests; defaults to the configured provider. */
  generateTitle?: (context: { userText: string; assistantText: string }) => Promise<string | null>;
}

const inFlight = new Set<string>();

function sanitizeTitle(raw: string): string | null {
  const cleaned = raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^["'`]+|["'`]+$/g, '')
    .trim()
    .slice(0, 80);
  return cleaned || null;
}

async function defaultGenerateTitle(context: { userText: string; assistantText: string }): Promise<string | null> {
  const config = getLLMConfig();
  const provider = createProvider({
    provider: config.provider,
    modelId: config.model || undefined,
    apiKey: config.apiKey,
    baseURL: config.baseURL,
    variant: config.variant,
    temperature: 0,
    maxTokens: 32,
  } as Parameters<typeof createProvider>[0]);
  const res = await provider.generate({
    messages: [
      {
        role: 'user',
        content:
          `Write a short title (at most 8 words, no quotes, no trailing period) ` +
          `for this coding session.\n\nUser: ${context.userText.slice(0, 300)}\nAssistant: ${context.assistantText.slice(0, 300)}`,
      },
    ],
    temperature: 0,
    maxTokens: 32,
  });
  return res?.content ? sanitizeTitle(res.content) : null;
}

/**
 * Generate and persist a session title from its first exchange.
 * Returns true when a new title was stored.
 */
export async function maybeGenerateSessionTitle(
  store: SessionStore,
  sessionId: string,
  options: AutoTitleOptions = {},
): Promise<boolean> {
  const flightKey = `${store.projectDir}::${sessionId}`;
  if (inFlight.has(flightKey)) return false;
  inFlight.add(flightKey);
  try {
    const loaded = store.loadSession(sessionId);
    if (!loaded) return false;
    const currentTitle = loaded.meta.title;
    const forced =
      options.force === true ||
      (options.forceTitleIfEquals !== undefined && currentTitle === options.forceTitleIfEquals);
    if (currentTitle && !forced) return false;

    const messages = loaded.records.filter((r) => r.type === 'message');
    const firstUser = messages.find((r) => r.data.role === 'user');
    const firstAssistant = messages.find((r) => r.data.role === 'assistant');
    const userText = typeof firstUser?.data.content === 'string' ? firstUser.data.content : '';
    const assistantText = typeof firstAssistant?.data.content === 'string' ? firstAssistant.data.content : '';
    if (!userText.trim() || !assistantText.trim()) return false;

    if (!options.generateTitle && !validateProviderConfig().ok) return false;
    const generate = options.generateTitle ?? defaultGenerateTitle;
    const generated = await generate({ userText, assistantText });
    const title = generated ? sanitizeTitle(generated) : null;
    if (!title) return false;
    store.updateMeta(sessionId, { title });
    return true;
  } catch {
    return false;
  } finally {
    inFlight.delete(flightKey);
  }
}

import type { LLMMessage } from '@codethon/llm-client';
import { getLLMConfig } from '../utils/config';
import { getDefaultModelId, resolveModelInfo } from '../llm/model-registry';
import { loadLayeredConfig, outputReserveForConfig } from '../utils/layered-config';
import { lazy } from '../utils/lazy';
import { maybeGenerateSessionTitle } from '../sessions/auto-title';
import { SessionStore, type LoadedSession } from '../sessions/session-store';

/**
 * REPL session persistence (ADR 0007): resolving which session to open,
 * recording turns, and history compaction. Moved out of repl.ts; repl.ts
 * re-exports these so existing consumers keep importing from there.
 */

// Startup performance: the AI SDK (via job-loop) and ContextManager load
// only when a compaction actually runs, not on REPL open.
const loadContextManager = lazy(() => import('../context/context-manager'));
const loadJobLoop = lazy(() => import('../cil/job-loop'));

export interface ReplSessionOptions {
  continue?: boolean;
  resumeId?: string;
  forkId?: string;
  forkAtSeq?: number;
}

export interface OpenReplSession {
  store: SessionStore;
  sessionId: string | null;
  history: LLMMessage[];
  created: boolean;
  forkedFrom?: string;
}

/** Parse a fork spec: `<session-id>` or `<session-id>@<seq>` (fork-at-message). */
export function parseForkSpec(spec: string): { sessionId: string; uptoSeq?: number } {
  const at = spec.lastIndexOf('@');
  if (at > 0) {
    const seq = Number.parseInt(spec.slice(at + 1), 10);
    if (Number.isFinite(seq) && seq > 0) return { sessionId: spec.slice(0, at), uptoSeq: seq };
  }
  return { sessionId: spec };
}

export function historyFromSession(loaded: LoadedSession): LLMMessage[] {
  const out: LLMMessage[] = [];
  for (const rec of loaded.records) {
    if (rec.type !== 'message') continue;
    out.push({
      role: rec.data.role === 'assistant' ? 'assistant' : 'user',
      content: typeof rec.data.content === 'string' ? rec.data.content : '',
    });
  }
  return out;
}

function latestReplSessionId(store: SessionStore): string | undefined {
  const candidates = store
    .listSessions()
    .filter((m) => m.kind === 'repl')
    .sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) ||
        b.createdAt.localeCompare(a.createdAt) ||
        b.sessionId.localeCompare(a.sessionId),
    );
  return candidates[0]?.sessionId;
}

/**
 * Resolve the REPL session for this launch (#77): fork > resume >
 * continue-latest-repl > fresh lazy session (created on first turn,
 * titled from it). Throws when an explicit resume/fork id is unknown.
 */
export function openReplSession(
  options: ReplSessionOptions = {},
  store: SessionStore = new SessionStore(),
): OpenReplSession {
  if (options.forkId) {
    const meta = store.forkSession(options.forkId, { uptoSeq: options.forkAtSeq });
    const loaded = store.loadSession(meta.sessionId);
    return {
      store,
      sessionId: meta.sessionId,
      history: loaded ? historyFromSession(loaded) : [],
      created: true,
      forkedFrom: options.forkId,
    };
  }
  const resumeId = options.resumeId ?? (options.continue ? latestReplSessionId(store) : undefined);
  if (resumeId) {
    const loaded = store.loadSession(resumeId);
    if (!loaded) throw new Error(`session not found: ${resumeId}`);
    store.updateMeta(resumeId, { status: 'open' });
    return { store, sessionId: resumeId, history: historyFromSession(loaded), created: false };
  }
  return { store, sessionId: null, history: [], created: false };
}

/** Persist one REPL exchange and append it to the in-memory history (auto-title on creation). */
export function recordReplTurn(state: OpenReplSession, userText: string, assistantText: string): void {
  let sessionId = state.sessionId;
  const createdNow = !sessionId;
  if (!sessionId) {
    const title = userText.trim().slice(0, 80);
    const meta = state.store.createSession({ kind: 'repl', title: title || undefined });
    sessionId = meta.sessionId;
    state.sessionId = sessionId;
  }
  state.store.appendRecord(sessionId, 'message', { role: 'user', content: userText });
  state.store.appendRecord(sessionId, 'message', { role: 'assistant', content: assistantText });
  state.history.push({ role: 'user', content: userText }, { role: 'assistant', content: assistantText });
  // Refine the truncated placeholder title after the first exchange (#148).
  if (createdNow) {
    void maybeGenerateSessionTitle(state.store, sessionId, { force: true });
  }
}

/** Compact REPL history via the ContextManager budget + structured summarizer when over window; persists a compaction event. */
export async function compactReplHistoryIfNeeded(state: OpenReplSession): Promise<boolean> {
  if (state.history.length <= 8) return false;
  const config = getLLMConfig();
  const modelId = config.model || getDefaultModelId(config.provider);
  const [{ ContextManager }, { buildStructuredCompactionSummary }] = await Promise.all([
    loadContextManager(),
    loadJobLoop(),
  ]);
  const manager = new ContextManager({
    provider: config.provider,
    modelId,
    outputReserveTokens: outputReserveForConfig(
      loadLayeredConfig({ cwd: process.cwd() }).config,
      resolveModelInfo(config.provider, modelId).contextWindow,
    ),
  });
  if (!manager.needsCompaction(state.history)) return false;
  const old = state.history.slice(0, -8);
  const keep = state.history.slice(-8);
  const goalText = (state.history.find((m) => m.role === 'user')?.content ?? '(repl session)').slice(0, 200);
  const { text, data } = buildStructuredCompactionSummary({
    goal: goalText,
    oldMessages: old,
    snapshot: { artifacts: [], checks: [], errors: [], toolCount: 0 },
    todos: [],
  });
  state.history = [{ role: 'assistant', content: text }, ...keep];
  if (state.sessionId) {
    try {
      state.store.appendRecord(state.sessionId, 'compaction', {
        at: new Date().toISOString(),
        goal: goalText,
        summary: text,
        ...data,
        droppedMessages: old.length,
      });
    } catch (err) {
      console.error(
        `[codethon] warning: compaction record persistence failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return true;
}

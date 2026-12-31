import type { JobResult, JobStatus } from './cil/job-loop';
import type {
  OrchestratedAgentState,
  OrchestratedAgentStatus,
  OrchestratorEvent,
  RegisterResult,
} from './cil/agent-orchestrator';

/**
 * One event from a run's `/events/:runId` SSE stream. The server sends
 * `{ type, ...payload }` for each kind, so the payload fields are the
 * ones documented on JobStatus / JobResult.
 */
export type ExecuteEvent =
  | { type: 'start'; goal: string }
  | ({ type: 'status' } & JobStatus)
  | { type: 'token'; text: string }
  | ({ type: 'result' } & JobResult)
  | { type: 'error'; message: string }
  | { type: 'subscribed'; data: { runId: string; status: string } };

/** One event from the `/events` SSE stream: a supervisor lifecycle event. */
export type AgentStreamEvent = OrchestratorEvent & { type: 'agent' };

/** Back-compat name: what the `execute` onEvent callback receives. */
export type ClientEvent = ExecuteEvent;

/** `agents.cancel`: settled agent, or a structured refusal (unknown/finished). */
export type CancelAgentResult = { ok: true; status: OrchestratedAgentStatus } | { ok: false; error: string };

/** `agents.message`: delivered now, or queued/refused. */
export type MessageAgentResult = { ok: true; delivered: boolean } | { ok: false; error: string };

/** `blackboard.set`: stored, or rejected (empty key/value). */
export type BlackboardSetResult = { ok: true } | { ok: false; error: string };

export interface AgentCreateInput {
  name: string;
  prompt: string;
  dependsOn?: string[];
  agent?: string;
  maxIterations?: number;
}

export interface AgentsApi {
  create(input: AgentCreateInput): Promise<RegisterResult>;
  list(): Promise<{ agents: OrchestratedAgentState[] }>;
  get(name: string): Promise<OrchestratedAgentState>;
  message(name: string, text: string): Promise<MessageAgentResult>;
  cancel(name: string): Promise<CancelAgentResult>;
}

export interface BlackboardApi {
  set(key: string, value: string): Promise<BlackboardSetResult>;
  list(): Promise<{ notes: Record<string, string> }>;
}

export interface RunApi {
  /** Start a run: POST /execute returns { runId, status }. */
  execute(
    goal: string,
    opts?: {
      askMode?: boolean;
      dryRun?: boolean;
      maxIterations?: number;
      maxElapsedMs?: number;
      maxTokens?: number;
      maxCostUsd?: number;
      modelOverride?: { provider: string; modelId: string };
      agentPreset?: { name: string; model?: string; systemPrompt?: string };
      executionContext?: string;
      resume?: { sessionId?: string };
    },
  ): Promise<{ runId: string; status: string }>;
  /** Get run status: GET /runs/:runId. */
  get(runId: string): Promise<{ runId: string; goal: string; status: string; result?: JobResult; error?: string }>;
  /** List all runs: GET /runs. */
  list(): Promise<{
    runs: Array<{ id: string; goal: string; status: string; startTime: number; endTime?: number }>;
    count: number;
  }>;
  /** Cancel a run: POST /runs/:runId/cancel. */
  cancel(runId: string): Promise<{ ok: boolean; runId: string }>;
  /** Subscribe to run events: GET /events/:runId (SSE). Calls onEvent for each event. */
  subscribe(runId: string, onEvent: (event: ExecuteEvent) => void): Promise<void>;
}

export interface Client {
  run: RunApi;
  agents: AgentsApi;
  blackboard: BlackboardApi;
}

export function createClient(baseUrl: string): Client {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;

  async function request<T>(method: 'GET' | 'POST', pathname: string, body?: unknown): Promise<T> {
    const res = await fetch(`${base}${pathname}`, {
      method,
      ...(body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    });
    const parsed = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok && res.status !== 400) {
      throw new Error(`${method} ${pathname} failed: HTTP ${res.status}${parsed.error ? ` (${parsed.error})` : ''}`);
    }
    return parsed;
  }

  async function execute(
    goal: string,
    opts?: {
      askMode?: boolean;
      dryRun?: boolean;
      maxIterations?: number;
      modelOverride?: { provider: string; modelId: string };
      agentPreset?: { name: string; model?: string; systemPrompt?: string };
      executionContext?: string;
      resume?: { sessionId?: string };
    },
  ): Promise<{ runId: string; status: string }> {
    return request<{ runId: string; status: string }>('POST', '/execute', { goal, ...opts });
  }

  async function getRun(
    runId: string,
  ): Promise<{ runId: string; goal: string; status: string; result?: JobResult; error?: string }> {
    return request('GET', `/runs/${encodeURIComponent(runId)}`);
  }

  async function listRuns(): Promise<{
    runs: Array<{ id: string; goal: string; status: string; startTime: number; endTime?: number }>;
    count: number;
  }> {
    return request('GET', '/runs');
  }

  async function cancelRun(runId: string): Promise<{ ok: boolean; runId: string }> {
    return request('POST', `/runs/${encodeURIComponent(runId)}/cancel`);
  }

  async function subscribe(runId: string, onEvent: (event: ExecuteEvent) => void): Promise<void> {
    const controller = new AbortController();
    const res = await fetch(`${base}/events/${encodeURIComponent(runId)}`, { signal: controller.signal });
    if (!res.ok) throw new Error(`subscribe failed: HTTP ${res.status}`);
    const reader = res.body?.getReader();
    if (!reader) throw new Error('subscribe: no response body');
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          if (!line.startsWith('data: ')) continue;
          const data = line.slice('data: '.length);
          let parsed: unknown;
          try {
            parsed = JSON.parse(data);
          } catch {
            continue;
          }
          const event = parsed as ExecuteEvent;
          onEvent(event);
          // Stop subscribing once the run settles and close the stream.
          if (event.type === 'result' || event.type === 'error') {
            controller.abort();
            return;
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }

  const run: RunApi = { execute, get: getRun, list: listRuns, cancel: cancelRun, subscribe };

  const agents: AgentsApi = {
    create: (input) => request('POST', '/agents', input),
    list: () => request('GET', '/agents'),
    get: (name) => request('GET', `/agents/${encodeURIComponent(name)}`),
    message: (name, text) => request('POST', `/agents/${encodeURIComponent(name)}/message`, { message: text }),
    cancel: (name) => request('POST', `/agents/${encodeURIComponent(name)}/cancel`),
  };

  const blackboard: BlackboardApi = {
    set: (key, value) => request('POST', '/blackboard', { key, value }),
    list: () => request('GET', '/blackboard'),
  };

  return { run, agents, blackboard };
}

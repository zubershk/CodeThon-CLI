import type { JobResult, JobStatus } from './cil/job-loop';
import type {
  OrchestratedAgentState,
  OrchestratedAgentStatus,
  OrchestratorEvent,
  RegisterResult,
} from './cil/agent-orchestrator';

/**
 * One event from the `/execute` SSE stream. The server sends
 * `{ type, ...payload }` for each kind, so the payload fields are the
 * ones documented on JobStatus / JobResult.
 */
export type ExecuteEvent =
  | { type: 'start'; goal: string }
  | ({ type: 'status' } & JobStatus)
  | { type: 'token'; text: string }
  | ({ type: 'result' } & JobResult)
  | { type: 'error'; message: string };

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

export interface Client {
  execute(goal: string, onEvent?: (event: ExecuteEvent) => void): Promise<JobResult>;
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
    // 400 carries structured { ok:false, error } refusals the caller handles.
    if (!res.ok && res.status !== 400) {
      throw new Error(`${method} ${pathname} failed: HTTP ${res.status}${parsed.error ? ` (${parsed.error})` : ''}`);
    }
    return parsed;
  }

  async function execute(goal: string, onEvent?: (event: ExecuteEvent) => void): Promise<JobResult> {
    const res = await fetch(`${base}/execute?goal=${encodeURIComponent(goal)}`);
    if (!res.ok) {
      throw new Error(`execute failed: HTTP ${res.status}`);
    }
    const text = await res.text();
    let result: JobResult | null = null;
    const events = text
      .split('\n\n')
      .map((block) => (block.startsWith('data: ') ? block.slice('data: '.length) : null))
      .filter((block): block is string => block != null);
    for (const data of events) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(data);
      } catch {
        continue;
      }
      const event = parsed as ExecuteEvent;
      onEvent?.(event);
      if (event.type === 'result') result = event;
    }
    if (result === null) {
      throw new Error('execute returned no result event');
    }
    return result;
  }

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

  return { execute, agents, blackboard };
}

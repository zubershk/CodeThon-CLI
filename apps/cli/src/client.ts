import type { JobResult } from './cil/job-loop';

export interface ClientEvent {
  type: string;
  [key: string]: any;
}

export interface AgentCreateInput {
  name: string;
  prompt: string;
  dependsOn?: string[];
  agent?: string;
  maxIterations?: number;
}

export interface AgentsApi {
  create(input: AgentCreateInput): Promise<any>;
  list(): Promise<{ agents: any[] }>;
  get(name: string): Promise<any>;
  message(name: string, text: string): Promise<any>;
  cancel(name: string): Promise<any>;
}

export interface BlackboardApi {
  set(key: string, value: string): Promise<any>;
  list(): Promise<{ notes: Record<string, string> }>;
}

export interface Client {
  execute(goal: string, onEvent?: (event: ClientEvent) => void): Promise<JobResult>;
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

  async function execute(goal: string, onEvent?: (event: ClientEvent) => void): Promise<JobResult> {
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
      let event: any;
      try {
        event = JSON.parse(data);
      } catch {
        continue;
      }
      onEvent?.(event);
      if (event.type === 'result') result = event as JobResult;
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

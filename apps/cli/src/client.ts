import type { JobResult } from './cil/job-loop';

export interface ClientEvent {
  type: string;
  [key: string]: any;
}

export interface Client {
  execute(goal: string, onEvent?: (event: ClientEvent) => void): Promise<JobResult>;
}

export function createClient(baseUrl: string): Client {
  const base = baseUrl.endsWith('/') ? baseUrl.slice(0, -1) : baseUrl;

  async function execute(goal: string, onEvent?: (event: ClientEvent) => void): Promise<JobResult> {
    const res = await fetch(`${base}/execute?goal=${encodeURIComponent(goal)}`);
    if (!res.ok) {
      throw new Error(`execute failed: HTTP ${res.status}`);
    }
    const text = await res.text();
    console.log('[DEBUG client.execute]', goal, JSON.stringify(text));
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

  return { execute };
}

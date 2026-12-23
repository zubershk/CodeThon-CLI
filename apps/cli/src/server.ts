import http from 'node:http';
import { JobLoop, type JobResult, type JobStatus } from './cil/job-loop';
import { AgentOrchestrator, augmentPromptWithDependencies } from './cil/agent-orchestrator';
import { createDefaultApprovalPort } from './utils/approval-rules';
import type { AgentPreset } from './agents/agent-presets';

export interface ServerHandle {
  server: http.Server;
  port: number;
  close: () => Promise<void>;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf-8')));
    req.on('error', reject);
  });
}

function sendEvent(res: http.ServerResponse, obj: unknown) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
}

async function readJsonObject(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readBody(req));
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

/**
 * A single run managed by the server core. The server owns the JobLoop
 * lifecycle; clients query status and subscribe to events via HTTP/SSE.
 */
interface RunEntry {
  runId: string;
  goal: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  result?: JobResult;
  error?: string;
  startTime: number;
  endTime?: number;
  /** Buffered SSE events for late-connecting clients. */
  events: Array<{ type: string; data: unknown }>;
  /** SSE subscribers for this run. */
  subscribers: Set<http.ServerResponse>;
  loop?: JobLoop;
  cancelRequested: boolean;
}

export function createServer() {
  // SSE subscribers for the supervisor lifecycle stream (#221).
  const globalSubscribers = new Set<http.ServerResponse>();
  const broadcastGlobal = (event: unknown) => {
    for (const subscriber of globalSubscribers) {
      try {
        sendEvent(subscriber, event);
      } catch {
        globalSubscribers.delete(subscriber);
      }
    }
  };

  // Run management: runId -> RunEntry. The server core owns all JobLoops.
  const runs = new Map<string, RunEntry>();
  let runCounter = 0;

  function newRunId(): string {
    return `run-${++runCounter}`;
  }

  function broadcastToRun(runId: string, event: { type: string; data: unknown }) {
    const entry = runs.get(runId);
    if (!entry) return;
    entry.events.push(event);
    // Cap buffer to avoid unbounded memory growth.
    if (entry.events.length > 500) entry.events.shift();
    for (const subscriber of entry.subscribers) {
      try {
        sendEvent(subscriber, event);
      } catch {
        entry.subscribers.delete(subscriber);
      }
    }
  }

  // Running agent name -> loop, so POST /agents/:name/cancel can abort one.
  const agentLoops = new Map<string, JobLoop>();
  const orchestrator = new AgentOrchestrator({
    launch: async (spec, dependencies) => {
      const loop = new JobLoop(process.cwd(), spec.maxIterations ?? 12, false, false, false, {}, {});
      agentLoops.set(spec.name, loop);
      try {
        const result = await loop.execute(augmentPromptWithDependencies(spec.prompt, dependencies));
        return { success: result.success, summary: result.summary };
      } finally {
        agentLoops.delete(spec.name);
      }
    },
    onEvent: (event) => broadcastGlobal({ type: 'agent', ...event }),
    cancel: (name) => {
      agentLoops.get(name)?.cancel('Cancelled via API.');
    },
  });

  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url ?? '', `http://${req.headers.host ?? 'localhost'}`);
    const segments = url.pathname.split('/').filter(Boolean);

    // ─── Health ──────────────────────────────────────────────────────
    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    // ─── List runs ───────────────────────────────────────────────────
    if (url.pathname === '/runs' && req.method === 'GET') {
      const list = [...runs.values()].map((e) => ({
        id: e.runId,
        goal: e.goal,
        status: e.status,
        startTime: e.startTime,
        endTime: e.endTime,
        result: e.result,
        error: e.error,
      }));
      sendJson(res, 200, { runs: list, count: list.length });
      return;
    }

    // ─── Execute — start a run (server owns the JobLoop) ─────────────
    if (url.pathname === '/execute' && req.method === 'POST') {
      const body = await readJsonObject(req);
      const goal = body && typeof body.goal === 'string' ? body.goal : null;
      if (!goal) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('missing goal');
        return;
      }

      const runId = newRunId();
      const entry: RunEntry = {
        runId,
        goal,
        status: 'running',
        startTime: Date.now(),
        events: [],
        subscribers: new Set(),
        cancelRequested: false,
      };
      runs.set(runId, entry);

      // Extract execution options from request body.
      const askMode = body && typeof body.askMode === 'boolean' ? body.askMode : false;
      const dryRun = body && typeof body.dryRun === 'boolean' ? body.dryRun : false;
      const maxIterations = body && typeof body.maxIterations === 'number' ? body.maxIterations : 40;
      const modelOverride =
        body && body.modelOverride && typeof body.modelOverride === 'object'
          ? (body.modelOverride as { provider: string; modelId: string })
          : undefined;
      const agentPreset =
        body && body.agentPreset && typeof body.agentPreset === 'object'
          ? (body.agentPreset as unknown as AgentPreset)
          : undefined;

      // Fire the JobLoop in the background; clients poll /runs/:id or
      // subscribe to /events/:id for live updates. The server core owns
      // the loop lifecycle — the REPL/TUI is a thin client.
      const loop = new JobLoop(
        process.cwd(),
        maxIterations,
        askMode,
        dryRun,
        false,
        {},
        {
          approvalPort: createDefaultApprovalPort(process.cwd()),
          modelOverride,
          agentPreset,
        },
      );
      entry.loop = loop;

      void loop
        .execute(
          goal,
          (status: JobStatus) => {
            if (status.done) {
              entry.status = status.error ? 'failed' : 'completed';
              entry.endTime = Date.now();
            }
            broadcastToRun(runId, { type: 'status', data: status });
          },
          (text: string) => {
            broadcastToRun(runId, { type: 'token', data: { text } });
          },
        )
        .then((result: JobResult) => {
          entry.status = 'completed';
          entry.result = result;
          entry.endTime = Date.now();
          broadcastToRun(runId, { type: 'result', data: result });
        })
        .catch((err: Error) => {
          entry.status = 'failed';
          entry.error = err.message;
          entry.endTime = Date.now();
          broadcastToRun(runId, { type: 'error', data: { message: err.message } });
        });

      sendJson(res, 200, { runId, status: 'running' });
      return;
    }

    // ─── Get run status ─────────────────────────────────────────────
    if (segments[0] === 'runs' && segments.length === 2 && req.method === 'GET') {
      const runId = segments[1];
      const entry = runs.get(runId);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `unknown run "${runId}"` }));
        return;
      }
      sendJson(res, 200, {
        id: entry.runId,
        goal: entry.goal,
        status: entry.status,
        startTime: entry.startTime,
        endTime: entry.endTime,
        result: entry.result,
        error: entry.error,
      });
      return;
    }

    // ─── Cancel run ──────────────────────────────────────────────────
    if (segments[0] === 'runs' && segments.length === 3 && segments[2] === 'cancel' && req.method === 'POST') {
      const runId = segments[1];
      const entry = runs.get(runId);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `unknown run "${runId}"` }));
        return;
      }
      entry.cancelRequested = true;
      entry.loop?.cancel('Cancelled via API.');
      entry.status = 'cancelled';
      entry.endTime = Date.now();
      broadcastToRun(runId, { type: 'cancelled', data: { runId } });
      sendJson(res, 200, { ok: true, runId });
      return;
    }

    // ─── SSE events for a specific run ───────────────────────────────
    if (segments[0] === 'events' && segments.length === 2 && req.method === 'GET') {
      const runId = segments[1];
      const entry = runs.get(runId);
      if (!entry) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: `unknown run "${runId}"` }));
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      // Replay buffered events so late-connecting clients catch up.
      for (const ev of entry.events) sendEvent(res, ev);
      sendEvent(res, { type: 'subscribed', data: { runId, status: entry.status } });
      entry.subscribers.add(res);
      req.on('close', () => entry.subscribers.delete(res));
      req.on('error', () => entry.subscribers.delete(res));
      return;
    }

    // ─── Global SSE (supervisor lifecycle, #221) ─────────────────────
    if (url.pathname === '/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': subscribed\n\n');
      globalSubscribers.add(res);
      req.on('close', () => globalSubscribers.delete(res));
      return;
    }

    // ─── Orchestration API (#221). ──────────────────────────────────
    if (segments[0] === 'agents') {
      if (segments.length === 1) {
        if (req.method === 'GET') {
          sendJson(res, 200, { agents: orchestrator.list() });
          return;
        }
        if (req.method === 'POST') {
          const body = await readJsonObject(req);
          if (!body) {
            sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
            return;
          }
          if (typeof body.prompt !== 'string' || !body.prompt.trim()) {
            sendJson(res, 400, { ok: false, error: 'prompt is required' });
            return;
          }
          const registered = orchestrator.register({
            name: typeof body.name === 'string' ? body.name : '',
            prompt: body.prompt,
            dependsOn: Array.isArray(body.dependsOn)
              ? body.dependsOn.filter((d): d is string => typeof d === 'string')
              : undefined,
            agent: typeof body.agent === 'string' ? body.agent : undefined,
            maxIterations: typeof body.maxIterations === 'number' ? body.maxIterations : undefined,
          });
          sendJson(res, registered.ok ? 200 : 400, registered);
          return;
        }
      }
      const name = segments[1] ? decodeURIComponent(segments[1]) : '';
      if (segments.length === 2 && req.method === 'GET') {
        const state = orchestrator.get(name);
        if (!state) {
          sendJson(res, 404, { error: `unknown agent "${name}"` });
          return;
        }
        sendJson(res, 200, state);
        return;
      }
      if (segments[2] === 'cancel' && req.method === 'POST') {
        const cancelled = orchestrator.cancel(name);
        sendJson(res, cancelled.ok ? 200 : 400, cancelled);
        return;
      }
      if (segments[2] === 'message' && req.method === 'POST') {
        const body = await readJsonObject(req);
        if (!body) {
          sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const message = typeof body.message === 'string' ? body.message : '';
        if (!message.trim()) {
          sendJson(res, 400, { ok: false, error: 'message is required' });
          return;
        }
        const posted = orchestrator.postMessage(name, message, 'api');
        sendJson(res, posted.ok ? 200 : 400, posted);
        return;
      }
    }

    // ─── Blackboard ──────────────────────────────────────────────────
    if (url.pathname === '/blackboard') {
      if (req.method === 'GET') {
        sendJson(res, 200, { notes: orchestrator.blackboardAll() });
        return;
      }
      if (req.method === 'POST') {
        const body = await readJsonObject(req);
        if (!body) {
          sendJson(res, 400, { ok: false, error: 'invalid JSON body' });
          return;
        }
        const set = orchestrator.blackboardSet(String(body.key ?? ''), String(body.value ?? ''));
        sendJson(res, set.ok ? 200 : 400, set);
        return;
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found');
  });

  return { server };
}

export async function startServer(port = 0, host = '127.0.0.1'): Promise<ServerHandle> {
  const { server } = createServer();
  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => reject(err);
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });
  const addr = server.address();
  const portNum = typeof addr === 'string' ? parseInt(addr.split(':').pop() ?? '0', 10) : (addr?.port ?? 0);
  return {
    server,
    port: portNum,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const DEFAULT_SERVICE_PORT = 4096;

/** `ct serve` — entry point for the background service process. */
export async function serveCommand(port: number = DEFAULT_SERVICE_PORT): Promise<void> {
  const { server, port: actualPort } = await startServer(port);
  // Print the port to stdout so the service launcher can capture it.
  process.stdout.write(`PORT:${actualPort}\n`);

  // Keep the process alive until killed.
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

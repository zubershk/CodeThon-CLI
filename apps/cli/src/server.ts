import http from 'node:http';
import { JobLoop, type JobResult, type JobStatus, type ResumeFromCheckpoint, type TurnUsage } from './cil/job-loop';
import { AgentOrchestrator, augmentPromptWithDependencies } from './cil/agent-orchestrator';
import { createDefaultApprovalPort } from './utils/approval-rules';
import { canonicalProjectKey } from './utils/config';
import { SessionStore } from './sessions/session-store';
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
    const parsed: unknown = JSON.parse((await readBody(req)).replace(/^\uFEFF/, ''));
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

function sumUsageRecords(store: SessionStore, sessionId: string): TurnUsage {
  const totals: TurnUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, estimated: false };
  const loaded = store.loadSession(sessionId);
  if (!loaded) return totals;
  for (const rec of loaded.records) {
    if (rec.type !== 'usage') continue;
    totals.promptTokens += typeof rec.data.promptTokens === 'number' ? rec.data.promptTokens : 0;
    totals.completionTokens += typeof rec.data.completionTokens === 'number' ? rec.data.completionTokens : 0;
    totals.totalTokens += typeof rec.data.totalTokens === 'number' ? rec.data.totalTokens : 0;
    totals.costUsd += typeof rec.data.costUsd === 'number' ? rec.data.costUsd : 0;
    if (rec.data.estimated === true) totals.estimated = true;
  }
  return totals;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parseAgentPreset(value: unknown): AgentPreset | undefined {
  if (!isRecord(value)) return undefined;
  const name = typeof value.name === 'string' && value.name.trim() ? value.name : undefined;
  const systemPrompt = typeof value.systemPrompt === 'string' ? value.systemPrompt : undefined;
  if (!name && !systemPrompt && typeof value.model !== 'string') return undefined;
  const permission =
    value.permission === 'allow' || value.permission === 'ask' || value.permission === 'deny'
      ? value.permission
      : undefined;
  return {
    name: name ?? 'server-agent',
    description: typeof value.description === 'string' ? value.description : '',
    model: typeof value.model === 'string' && value.model.trim() ? value.model : undefined,
    permission,
    maxIterations:
      typeof value.maxIterations === 'number' && Number.isFinite(value.maxIterations) && value.maxIterations > 0
        ? Math.floor(value.maxIterations)
        : undefined,
    hidden: value.hidden === true,
    systemPrompt: systemPrompt ?? '',
    source: typeof value.source === 'string' && value.source.trim() ? value.source : 'server-request',
    readonly: value.readonly === true ? true : undefined,
  };
}

function resolveServerResume(
  resume: { sessionId?: string } | undefined,
): { resumeFrom: ResumeFromCheckpoint; goal: string } | null {
  if (!resume) return null;
  const store = new SessionStore(canonicalProjectKey(process.cwd()));
  const checkpoint = resume.sessionId
    ? JobLoop.loadStoredCheckpoint(store, resume.sessionId)
    : JobLoop.findLatestResumableRunSession(store);
  if (!checkpoint) return null;
  return {
    goal: checkpoint.goal,
    resumeFrom: {
      conversation: checkpoint.conversation,
      iteration: checkpoint.iteration,
      snapshot: checkpoint.snapshot,
      usage: sumUsageRecords(store, checkpoint.sessionId),
    },
  };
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
      const resumeRequest =
        body && body.resume && typeof body.resume === 'object' && !Array.isArray(body.resume)
          ? (body.resume as { sessionId?: unknown })
          : null;
      if (body?.resume != null && !resumeRequest) {
        sendJson(res, 400, { error: 'resume must be an object when provided' });
        return;
      }
      if (resumeRequest && resumeRequest.sessionId !== undefined && typeof resumeRequest.sessionId !== 'string') {
        sendJson(res, 400, { error: 'resume.sessionId must be a string when provided' });
        return;
      }

      let resumeFrom: ResumeFromCheckpoint | undefined;
      let resumedGoal = '';
      if (resumeRequest) {
        const resolved = resolveServerResume({
          sessionId: typeof resumeRequest.sessionId === 'string' ? resumeRequest.sessionId : undefined,
        });
        if (!resolved) {
          sendJson(res, 404, {
            error: resumeRequest.sessionId
              ? `No resumable checkpoint for session ${resumeRequest.sessionId}`
              : 'No resumable execution session found',
          });
          return;
        }
        resumeFrom = resolved.resumeFrom;
        resumedGoal = resolved.goal;
      }

      const requestedGoal = body && typeof body.goal === 'string' ? body.goal.trim() : '';
      const goal = requestedGoal || resumedGoal.trim();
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

      // Extract and validate execution options from request body.
      if (body?.askMode !== undefined && typeof body.askMode !== 'boolean') {
        runs.delete(runId);
        sendJson(res, 400, { error: 'askMode must be a boolean when provided' });
        return;
      }
      if (body?.dryRun !== undefined && typeof body.dryRun !== 'boolean') {
        runs.delete(runId);
        sendJson(res, 400, { error: 'dryRun must be a boolean when provided' });
        return;
      }
      if (body?.executionContext !== undefined && typeof body.executionContext !== 'string') {
        runs.delete(runId);
        sendJson(res, 400, { error: 'executionContext must be a string when provided' });
        return;
      }
      if (
        body?.maxIterations !== undefined &&
        (typeof body.maxIterations !== 'number' || !Number.isFinite(body.maxIterations) || body.maxIterations < 1)
      ) {
        runs.delete(runId);
        sendJson(res, 400, { error: 'maxIterations must be a positive number when provided' });
        return;
      }
      const askMode = body?.askMode === true;
      const dryRun = body?.dryRun === true;
      const maxIterations = typeof body?.maxIterations === 'number' ? Math.floor(body.maxIterations) : 150;
      const maxElapsedMs =
        typeof body?.maxElapsedMs === 'number' && Number.isFinite(body.maxElapsedMs) && body.maxElapsedMs > 0
          ? Math.floor(body.maxElapsedMs)
          : undefined;
      const maxTokens =
        typeof body?.maxTokens === 'number' && Number.isFinite(body.maxTokens) && body.maxTokens > 0
          ? Math.floor(body.maxTokens)
          : undefined;
      const maxCostUsd =
        typeof body?.maxCostUsd === 'number' && Number.isFinite(body.maxCostUsd) && body.maxCostUsd > 0
          ? Math.floor(body.maxCostUsd)
          : undefined;

      let modelOverride: { provider: string; modelId: string } | undefined;
      if (body?.modelOverride !== undefined) {
        if (
          !isRecord(body.modelOverride) ||
          typeof body.modelOverride.provider !== 'string' ||
          !body.modelOverride.provider.trim() ||
          typeof body.modelOverride.modelId !== 'string' ||
          !body.modelOverride.modelId.trim()
        ) {
          runs.delete(runId);
          sendJson(res, 400, { error: 'modelOverride must contain string provider and modelId' });
          return;
        }
        modelOverride = {
          provider: body.modelOverride.provider,
          modelId: body.modelOverride.modelId,
        };
      }

      let agentPreset: AgentPreset | undefined;
      if (body?.agentPreset !== undefined) {
        agentPreset = parseAgentPreset(body.agentPreset);
        if (!agentPreset) {
          runs.delete(runId);
          sendJson(res, 400, { error: 'agentPreset must be an object with a name, model, or systemPrompt' });
          return;
        }
      }
      const executionContext =
        body && typeof body.executionContext === 'string' && body.executionContext.trim()
          ? body.executionContext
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
        { maxElapsedMs, maxTokens, maxCostUsd },
        {
          approvalPort: createDefaultApprovalPort(process.cwd()),
          modelOverride,
          agentPreset,
        },
      );
      entry.loop = loop;
      if (executionContext) loop.setExecutionContext(executionContext);

      void loop
        .execute(
          goal,
          (status: JobStatus) => {
            if (status.done && status.error) {
              entry.status = 'failed';
              entry.endTime = Date.now();
            }
            broadcastToRun(runId, { type: 'status', data: status });
          },
          (text: string) => {
            broadcastToRun(runId, { type: 'token', data: { text } });
          },
          resumeFrom,
        )
        .then((result: JobResult) => {
          entry.status = entry.cancelRequested ? 'cancelled' : result.success ? 'completed' : 'failed';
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
  process.stdout.write(`CodeThon API listening on http://127.0.0.1:${actualPort} (Ctrl+C to stop)\n`);
  // Print the port to stdout so the service launcher can capture it.
  process.stdout.write(`PORT:${actualPort}\n`);

  // Keep the process alive until killed.
  const shutdown = () => {
    server.close(() => process.exit(0));
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

import http from 'node:http';
import { JobLoop } from './cil/job-loop';
import { AgentOrchestrator, augmentPromptWithDependencies } from './cil/agent-orchestrator';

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

/**
 * Parse a request body as a JSON object. Returns null for invalid JSON or
 * non-object payloads (arrays, primitives) so routes answer one 400 shape.
 */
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

function streamExecute(res: http.ServerResponse, goal: string) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
  });
  sendEvent(res, { type: 'start', goal });
  const loop = new JobLoop(process.cwd(), 40, false, false, false, {}, {});
  loop
    .execute(
      goal,
      (status) => sendEvent(res, { type: 'status', ...status }),
      (text) => sendEvent(res, { type: 'token', text }),
    )
    .then((result) => {
      sendEvent(res, { type: 'result', ...result });
      res.end();
    })
    .catch((err) => {
      sendEvent(res, { type: 'error', message: err.message });
      res.end();
    });
}

export function createServer() {
  // SSE subscribers for the supervisor lifecycle stream (#221).
  const subscribers = new Set<http.ServerResponse>();
  const broadcast = (event: unknown) => {
    for (const subscriber of subscribers) {
      try {
        sendEvent(subscriber, event);
      } catch {
        subscribers.delete(subscriber);
      }
    }
  };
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
    onEvent: (event) => broadcast({ type: 'agent', ...event }),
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

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (url.pathname === '/execute') {
      let goal = url.searchParams.get('goal') ?? null;
      if (req.method === 'POST') {
        // Bad JSON is ignored here: the missing-goal 400 below still applies.
        const body = await readJsonObject(req);
        if (body && typeof body.goal === 'string') goal = body.goal;
      }
      if (!goal) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('missing goal');
        return;
      }
      streamExecute(res, goal);
      return;
    }

    // Orchestration API (#221).
    if (url.pathname === '/events' && req.method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write(': subscribed\n\n');
      subscribers.add(res);
      req.on('close', () => subscribers.delete(res));
      return;
    }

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

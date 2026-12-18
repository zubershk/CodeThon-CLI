import http from 'node:http';
import { JobLoop } from './cil/job-loop';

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

function sendEvent(res: http.ServerResponse, obj: any) {
  res.write(`data: ${JSON.stringify(obj)}\n\n`);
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
  const server = http.createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }
    const url = new URL(req.url ?? '', `http://${req.headers.host ?? 'localhost'}`);

    if (url.pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }

    if (url.pathname === '/execute') {
      let goal = url.searchParams.get('goal') ?? null;
      if (req.method === 'POST') {
        try {
          const body = JSON.parse(await readBody(req));
          if (typeof body.goal === 'string') goal = body.goal;
        } catch {
          /* ignore bad JSON; goal stays as-is */
        }
      }
      if (!goal) {
        res.writeHead(400, { 'Content-Type': 'text/plain' });
        res.end('missing goal');
        return;
      }
      streamExecute(res, goal);
      return;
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

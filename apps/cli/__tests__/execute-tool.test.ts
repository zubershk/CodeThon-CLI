import fs from 'fs';
import http from 'http';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ToolExecutor, getToolRegistration } from '../src/cil/tools';

/**
 * Code Mode execute tool (#202): runs JS in a sandbox with only `fetch`
 * and `tools` available (no direct filesystem access, imports, or
 * timers), returns the evaluated result serialized, never mutates the
 * agent conversation beyond its structured JSON output.
 */

let tmp: string;
let project: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-code-mode-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function executor(): ToolExecutor {
  return new ToolExecutor(project);
}

describe('execute tool (#202)', () => {
  it('is registered as an interaction tool', () => {
    const reg = getToolRegistration('execute');
    expect(reg).toBeDefined();
    expect(reg!.permission).toBe('interaction');
    expect(reg!.parallelSafe).toBe(false);
  });

  it('evaluates a simple arithmetic expression', async () => {
    const ex = executor();
    const result = await ex.execute({ id: 'e1', tool: 'execute', args: { code: '2 + 3 * 4' } });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('14');
  });

  it('cannot touch the filesystem through direct fs access', async () => {
    const ex = executor();
    const result = await ex.execute({ id: 'e2', tool: 'execute', args: { code: 'fs.readFileSync("/etc/passwd")' } });
    expect(result.error).toBeDefined();
    expect(result.output).toContain('not defined');
  });

  it('can fetch HTTP through the provided fetch', async () => {
    // A local server, not https://example.com: the test must not depend
    // on public internet (it flaked on loaded or egress-restricted
    // runners while the sandbox itself was fine).
    const srv = http.createServer((_req, res) => {
      res.writeHead(200);
      res.end('ok');
    });
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const { port } = srv.address() as { port: number };
    try {
      const ex = executor();
      const result = await ex.execute({
        id: 'e3',
        tool: 'execute',
        args: { code: `await fetch('http://127.0.0.1:${port}').then(r => r.status)` },
      });
      expect(result.error).toBeUndefined();
      expect(result.output).toContain('200');
    } finally {
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
  });

  it('results are structured JSON values', async () => {
    const ex = executor();
    const result = await ex.execute({ id: 'e4', tool: 'execute', args: { code: '{a: 1, b: [1,2,3]}' } });
    const parsed = JSON.parse(result.output);
    expect(parsed.a).toBe(1);
    expect(parsed.b).toEqual([1, 2, 3]);
  });

  it('timers are not available in the sandbox', async () => {
    const ex = executor();
    const result = await ex.execute({ id: 'e5', tool: 'execute', args: { code: 'setTimeout(() => {}, 0)' } });
    expect(result.error).toBeDefined();
    expect(result.output).toContain('setTimeout');
  });

  it('composable behavior: fetch JSON and return a filtered summary', async () => {
    const ex = executor();
    const result = await ex.execute({
      id: 'e6',
      tool: 'execute',
      args: {
        code: "(await fetch('https://example.com')).status > 0 ? 'online' : 'offline'",
      },
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('online');
  });
});

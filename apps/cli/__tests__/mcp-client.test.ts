import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = {
  content?: string;
  usage?: Usage;
  toolCall?: { id: string; tool: string; args: Record<string, unknown> };
};

const mockState = vi.hoisted(() => ({
  turns: [] as Turn[],
  captured: [] as string[][],
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'mock',
    supportsTools: true,
    getCost: () => 0,
    streamEvents: async function* (req: { messages: Array<{ content: string }> }) {
      mockState.captured.push(req.messages.map((m) => m.content));
      const turn = mockState.turns.shift() ?? { content: 'DONE: fallback' };
      if (turn.toolCall) {
        yield {
          type: 'tool-call',
          toolCallId: turn.toolCall.id,
          toolName: turn.toolCall.tool,
          input: turn.toolCall.args,
        };
      }
      if (turn.content) yield { type: 'text', text: turn.content };
      yield { type: 'finish', finishReason: 'stop', usage: turn.usage };
    },
    generate: async () => ({ content: 'unused' }),
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { McpClient } from '../src/mcp/mcp-client';
import { McpToolManager, namespacedToolName } from '../src/mcp/mcp-manager';
import { loadMcpServers, type McpServerConfig } from '../src/mcp/mcp-config';
import { ToolExecutor } from '../src/cil/tools';
import { JobLoop } from '../src/cil/job-loop';
import type { ApprovalPort, ApprovalPortRequest } from '../src/utils/approval-port';

const FIXTURE = path.join(__dirname, 'fixtures', 'mcp-echo-server.mjs');

function echoConfig(permission: McpServerConfig['permission'] = 'allow'): McpServerConfig {
  return { name: 'echo', command: process.execPath, args: [FIXTURE], env: {}, permission };
}

const tempDirs: string[] = [];
let testDir = '';

function makeTestDir(): string {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-mcp-'));
  tempDirs.push(testDir);
  return testDir;
}

afterEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('McpClient lifecycle (#122)', () => {
  it('initialize handshake, tools/list, call, ping, dispose', async () => {
    const client = new McpClient(echoConfig());
    try {
      await client.start();
      expect(client.state).toBe('ready');
      expect(client.tools.map((t) => t.name)).toEqual(['echo', 'add', 'die']);
      const echoed = await client.callTool('echo', { text: 'hello-mcp' });
      expect(echoed.isError).toBe(false);
      expect(echoed.output).toContain('hello-mcp');
      expect(await client.ping()).toBe(true);
      expect(client.stderrDiagnostics()).toContain('echo-fixture starting');
    } finally {
      await client.dispose();
    }
    expect(client.isRunning()).toBe(false);
    expect(await client.ping()).toBe(false);
  }, 20_000);
});

describe('McpToolManager permissions (#122)', () => {
  it('allow: namespaced definitions + executor round-trip', async () => {
    const manager = new McpToolManager([echoConfig('allow')]);
    await manager.start();
    try {
      const names = manager
        .definitions()
        .map((d) => d.name)
        .sort();
      expect(names).toEqual(['mcp_echo_add', 'mcp_echo_die', 'mcp_echo_echo']);
      expect(manager.isParallelSafe('mcp_echo_echo')).toBe(true); // readOnlyHint
      expect(manager.isParallelSafe('mcp_echo_add')).toBe(false);

      const executor = new ToolExecutor(makeTestDir(), false, false, undefined, manager);
      expect(executor.getProviderToolDefinitions().some((d) => d.name === 'mcp_echo_echo')).toBe(true);
      const result = await executor.execute({ id: 'c1', tool: 'mcp_echo_add', args: { a: 2, b: 3 } } as any);
      expect(result.error).toBeUndefined();
      expect(result.output).toContain('5');
    } finally {
      await manager.dispose();
    }
  }, 20_000);

  it('deny: calls blocked without invoking the tool', async () => {
    const manager = new McpToolManager([echoConfig('deny')]);
    await manager.start();
    try {
      const outcome = await manager.call('mcp_echo_echo', { text: 'secret' }, 'c1');
      expect(outcome.error).toContain('denied by config');
      expect(outcome.output).toBe('');
    } finally {
      await manager.dispose();
    }
  }, 20_000);

  it('ask: routes through ApprovalPort (approve and deny)', async () => {
    const seen: ApprovalPortRequest[] = [];
    const approving: ApprovalPort = {
      request: async (req) => {
        seen.push(req);
        return true;
      },
    };
    const manager = new McpToolManager([echoConfig('ask')], { approvalPort: approving });
    await manager.start();
    try {
      const ok = await manager.call('mcp_echo_echo', { text: 'hi' }, 'c9');
      expect(ok.error).toBeUndefined();
      expect(ok.output).toContain('hi');
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ tool: 'mcp_echo_echo', permission: 'network', command: 'echo/echo' });
    } finally {
      await manager.dispose();
    }

    const denying: ApprovalPort = { request: async () => false };
    const manager2 = new McpToolManager([echoConfig('ask')], { approvalPort: denying });
    await manager2.start();
    try {
      const no = await manager2.call('mcp_echo_echo', { text: 'hi' }, 'c10');
      expect(no.error).toContain('rejected by user');
    } finally {
      await manager2.dispose();
    }
  }, 20_000);

  it('crash mid-run: bounded reconnect restores calls', async () => {
    const manager = new McpToolManager([echoConfig('allow')], {
      clientOptions: { reconnectBaseDelayMs: 50, connectTimeoutMs: 10_000 },
    });
    await manager.start();
    try {
      const died = await manager.call('mcp_echo_die', {}, 'c1');
      expect(died.error).toBeTruthy();
      const after = await manager.call('mcp_echo_echo', { text: 'alive-again' }, 'c2');
      expect(after.error).toBeUndefined();
      expect(after.output).toContain('alive-again');
    } finally {
      await manager.dispose();
    }
  }, 30_000);

  it('broken server degrades to a warning; other servers still work', async () => {
    const broken: McpServerConfig = {
      name: 'broken',
      command: 'codethon-nonexistent-command-xyz',
      args: [],
      env: {},
      permission: 'allow',
    };
    const manager = new McpToolManager([broken, echoConfig('allow')], { clientOptions: { connectTimeoutMs: 5_000 } });
    await manager.start();
    try {
      expect(manager.warnings.some((w) => w.includes('broken'))).toBe(true);
      expect(manager.definitions().map((d) => d.name)).toContain('mcp_echo_echo');
    } finally {
      await manager.dispose();
    }
  }, 20_000);
});

describe('loadMcpServers config (#122)', () => {
  it('parses valid entries, skips invalid ones, defaults permission to ask', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-mcp-home-'));
    tempDirs.push(home);
    fs.writeFileSync(
      path.join(home, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          good: { command: 'node', args: ['srv.js'], env: { FOO: 'bar' } },
          explicit: { command: 'node', permission: 'allow' },
          nocmd: { args: [] },
        },
      }),
      'utf-8',
    );

    const warnings: string[] = [];
    const servers = loadMcpServers(home, (msg) => warnings.push(msg));
    expect(servers.map((s) => s.name)).toEqual(['good', 'explicit']);
    expect(servers[0]).toMatchObject({ command: 'node', args: ['srv.js'], env: { FOO: 'bar' }, permission: 'ask' });
    expect(servers[1].permission).toBe('allow');
    expect(warnings.some((w) => w.includes('nocmd'))).toBe(true);
  });

  it('missing or corrupt config yields no servers', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-mcp-home-'));
    tempDirs.push(home);
    expect(loadMcpServers(home, () => {})).toEqual([]);
    fs.writeFileSync(path.join(home, 'mcp.json'), '{broken json', 'utf-8');
    expect(loadMcpServers(home, () => {})).toEqual([]);
  });
});

describe('namespacing (#122)', () => {
  it('sanitizes and bounds tool names', () => {
    expect(namespacedToolName('echo', 'add')).toBe('mcp_echo_add');
    expect(namespacedToolName('my server!', 'do thing')).toBe('mcp_my_server__do_thing');
    const long = namespacedToolName('s'.repeat(40), 't'.repeat(40));
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long).toMatch(/^mcp_/);
  });
});

describe('JobLoop MCP integration (#122)', () => {
  it('model tool-call reaches the MCP server and result returns to the model', async () => {
    const dir = makeTestDir();
    // MCP echo first, then the proven write+verify completion pattern.
    mockState.turns = [
      {
        toolCall: { id: '1', tool: 'mcp_echo_echo', args: { text: 'hello-from-loop' } },
        usage: { promptTokens: 3, completionTokens: 2, totalTokens: 5 },
      },
      {
        toolCall: { id: '2', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } },
        usage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 },
      },
      {
        toolCall: { id: '3', tool: 'run_command', args: { command: 'node --version' } },
        usage: { promptTokens: 4, completionTokens: 1, totalTokens: 5 },
      },
    ];
    const loop = new JobLoop(
      dir,
      40,
      false,
      false,
      false,
      {},
      {
        mcpServers: [echoConfig('allow')],
      },
    );
    const result = await loop.execute('build the thing and create out.txt');
    expect(result.success).toBe(true);
    const secondCall = mockState.captured[1]?.join('\n') ?? '';
    expect(secondCall).toContain('hello-from-loop');
  }, 30_000);
});

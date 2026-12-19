import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { mcpCommand, summarizeMcpServers } from '../src/commands/mcp';
import type { McpServerConfig } from '../src/mcp/mcp-config';

/**
 * `ct mcp list|test` (#new): inspect configured MCP servers and probe
 * their tools without starting a run. The connector is injected so
 * tests never spawn real servers.
 */

let tmp: string;
let home: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-mcp-cmd-'));
  home = path.join(tmp, 'home');
  fs.mkdirSync(home, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  fs.rmSync(path.join(home, 'mcp.json'), { force: true });
});

function writeConfig(servers: Record<string, unknown>): void {
  fs.writeFileSync(path.join(home, 'mcp.json'), JSON.stringify({ mcpServers: servers }), 'utf-8');
}

const echoConfig: McpServerConfig = { name: 'echo', command: 'node', args: ['server.js'], permission: 'ask' } as any;

describe('ct mcp (#new)', () => {
  it('summarizeMcpServers: empty config explains where to configure', () => {
    const lines = summarizeMcpServers([]);
    expect(lines.join('\n')).toMatch(/No MCP servers configured/);
    expect(lines.join('\n')).toContain('mcp.json');
  });

  it('summarizeMcpServers: lists name, command, permission', () => {
    const text = summarizeMcpServers([
      echoConfig,
      { name: 'fs', command: 'npx', args: ['-y', 'fs-server'], permission: 'allow' } as any,
    ]).join('\n');
    expect(text).toContain('echo');
    expect(text).toContain('node server.js');
    expect(text).toContain('ask');
    expect(text).toContain('fs');
    expect(text).toContain('allow');
  });

  it('list reads the user config', async () => {
    writeConfig({ echo: { command: 'node', args: ['server.js'], permission: 'ask' } });
    const result = await mcpCommand('list', undefined, { homeDir: home });
    expect(result.success).toBe(true);
    expect(result.message).toContain('echo');
    expect(result.data).toMatchObject({ servers: ['echo'] });
  });

  it('test probes a named server through the injected connector', async () => {
    writeConfig({ echo: { command: 'node', args: ['server.js'] } });
    const probed: string[] = [];
    const result = await mcpCommand('test', 'echo', {
      homeDir: home,
      connect: async (servers) => {
        probed.push(...servers.map((s) => s.name));
        return { tools: ['mcp_echo_echo'], warnings: [] };
      },
    });
    expect(probed).toEqual(['echo']);
    expect(result.success).toBe(true);
    expect(result.message).toContain('mcp_echo_echo');
    expect(result.data).toMatchObject({ tested: ['echo'], tools: ['mcp_echo_echo'] });
  });

  it('test with no name probes every configured server', async () => {
    writeConfig({
      echo: { command: 'node', args: ['a.js'] },
      fs: { command: 'npx', args: ['fs-server'] },
    });
    const probed: string[] = [];
    const result = await mcpCommand('test', undefined, {
      homeDir: home,
      connect: async (servers) => {
        probed.push(...servers.map((s) => s.name).sort());
        return { tools: [], warnings: [] };
      },
    });
    expect(probed).toEqual(['echo', 'fs']);
    expect(result.success).toBe(true);
  });

  it('test reports connection warnings as failure', async () => {
    writeConfig({ broken: { command: 'node', args: ['missing.js'] } });
    const result = await mcpCommand('test', 'broken', {
      homeDir: home,
      connect: async () => ({ tools: [], warnings: ['MCP server "broken" unavailable: spawn failed'] }),
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain('unavailable');
  });

  it('test of an unknown server fails with the configured names', async () => {
    writeConfig({ echo: { command: 'node', args: ['server.js'] } });
    const result = await mcpCommand('test', 'nope', {
      homeDir: home,
      connect: async () => ({ tools: [], warnings: [] }),
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain('nope');
    expect(result.message).toContain('echo');
  });

  it('unknown action is a usage error', async () => {
    const result = await mcpCommand('bogus', undefined, { homeDir: home });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/list|test/);
  });
});

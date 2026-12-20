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

  it('the empty-config hint names the real config path, not a hardcoded home', async () => {
    const result = await mcpCommand('list', undefined, { homeDir: home });
    expect(result.message).toContain(path.join(home, 'mcp.json'));
    expect(result.message).not.toContain('~/.codethon');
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

  it('add creates the config with command, args, env, and permission', async () => {
    const result = await mcpCommand('add', 'echo', {
      homeDir: home,
      add: { command: 'node', args: ['server.js'], envPairs: ['TOKEN=abc'], permission: 'allow' },
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ name: 'echo', permission: 'allow' });
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'mcp.json'), 'utf-8'));
    expect(saved.mcpServers.echo).toMatchObject({
      command: 'node',
      args: ['server.js'],
      env: { TOKEN: 'abc' },
      permission: 'allow',
    });
    // Round-trip: the new server is listed.
    const listed = await mcpCommand('list', undefined, { homeDir: home });
    expect(listed.data).toMatchObject({ servers: ['echo'] });
  });

  it('add merges into an existing config, preserving other servers', async () => {
    writeConfig({ echo: { command: 'node', args: ['server.js'] } });
    const result = await mcpCommand('add', 'fs', { homeDir: home, add: { command: 'npx', args: ['fs-server'] } });
    expect(result.success).toBe(true);
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'mcp.json'), 'utf-8'));
    expect(Object.keys(saved.mcpServers).sort()).toEqual(['echo', 'fs']);
    expect(saved.mcpServers.echo).toMatchObject({ command: 'node' });
    // Default permission is ask.
    expect(saved.mcpServers.fs).toMatchObject({ command: 'npx', permission: 'ask' });
  });

  it('add refuses to overwrite an existing server and leaves the file untouched', async () => {
    writeConfig({ echo: { command: 'node', args: ['server.js'] } });
    const before = fs.readFileSync(path.join(home, 'mcp.json'), 'utf-8');
    const result = await mcpCommand('add', 'echo', { homeDir: home, add: { command: 'other' } });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/already exists/i);
    expect(result.message).toContain('ct mcp remove echo');
    expect(fs.readFileSync(path.join(home, 'mcp.json'), 'utf-8')).toBe(before);
  });

  it('add without a command is a usage error and creates no file', async () => {
    const result = await mcpCommand('add', 'echo', { homeDir: home, add: {} });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/ct mcp add/);
    expect(fs.existsSync(path.join(home, 'mcp.json'))).toBe(false);
  });

  it('add rejects an invalid permission', async () => {
    const result = await mcpCommand('add', 'echo', { homeDir: home, add: { command: 'node', permission: 'yolo' } });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/allow\|ask\|deny/);
    expect(fs.existsSync(path.join(home, 'mcp.json'))).toBe(false);
  });

  it('add rejects a malformed env pair', async () => {
    const result = await mcpCommand('add', 'echo', { homeDir: home, add: { command: 'node', envPairs: ['oops'] } });
    expect(result.success).toBe(false);
    expect(result.message).toContain('oops');
    expect(fs.existsSync(path.join(home, 'mcp.json'))).toBe(false);
  });

  it('add refuses to clobber an unparseable config', async () => {
    fs.writeFileSync(path.join(home, 'mcp.json'), '{ not json', 'utf-8');
    const result = await mcpCommand('add', 'echo', { homeDir: home, add: { command: 'node' } });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/could not be parsed/i);
    expect(fs.readFileSync(path.join(home, 'mcp.json'), 'utf-8')).toBe('{ not json');
  });

  it('remove deletes the entry and keeps the others', async () => {
    writeConfig({
      echo: { command: 'node', args: ['server.js'] },
      fs: { command: 'npx', args: ['fs-server'] },
    });
    const result = await mcpCommand('remove', 'echo', { homeDir: home });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ removed: 'echo' });
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'mcp.json'), 'utf-8'));
    expect(Object.keys(saved.mcpServers)).toEqual(['fs']);
  });

  it('remove of an unknown server fails with the configured names', async () => {
    writeConfig({ echo: { command: 'node' } });
    const result = await mcpCommand('remove', 'nope', { homeDir: home });
    expect(result.success).toBe(false);
    expect(result.message).toContain('nope');
    expect(result.message).toContain('echo');
  });

  it('remove without a name is a usage error when nothing can be picked', async () => {
    writeConfig({ echo: { command: 'node' } });
    const result = await mcpCommand('remove', undefined, { homeDir: home });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/ct mcp remove/);
  });

  it('remove without a name asks the picker and removes the chosen server', async () => {
    writeConfig({ echo: { command: 'node' }, fs: { command: 'npx' } });
    const offered: string[] = [];
    const result = await mcpCommand('remove', undefined, {
      homeDir: home,
      select: async (_message, choices) => {
        offered.push(...choices.map((c) => c.value));
        return 'fs';
      },
    });
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ removed: 'fs' });
    expect(offered.sort()).toEqual(['echo', 'fs']);
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'mcp.json'), 'utf-8'));
    expect(Object.keys(saved.mcpServers)).toEqual(['echo']);
  });

  it('a cancelled picker leaves the config untouched', async () => {
    writeConfig({ echo: { command: 'node' } });
    const result = await mcpCommand('remove', undefined, { homeDir: home, select: async () => undefined });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/cancel/i);
    const saved = JSON.parse(fs.readFileSync(path.join(home, 'mcp.json'), 'utf-8'));
    expect(Object.keys(saved.mcpServers)).toEqual(['echo']);
  });

  it('unknown action is a usage error', async () => {
    const result = await mcpCommand('bogus', undefined, { homeDir: home });
    expect(result.success).toBe(false);
    expect(result.message).toMatch(/list\|test\|add\|remove/);
  });
});

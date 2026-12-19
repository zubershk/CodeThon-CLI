import { describe, expect, it } from 'vitest';
import { checkMcpServers, commandExists } from '../src/commands/doctor';
import type { McpServerConfig } from '../src/mcp/mcp-config';

/**
 * Doctor MCP check (#new): configured MCP servers are reported with
 * their reachability, so a broken ~/.codethon/mcp.json surfaces at
 * `ct doctor` time instead of mid-run. Never spawns servers.
 */

const serverConfig = (name: string, command: string): McpServerConfig => ({
  name,
  command,
  args: [],
  env: {},
  permission: 'ask',
});

const nodeServer = (name: string): McpServerConfig => serverConfig(name, process.execPath);
const missingServer = (name: string): McpServerConfig => serverConfig(name, `no-such-binary-${name}`);

describe('doctor MCP check (#new)', () => {
  it('commandExists: absolute existing path is found, nonsense is not', () => {
    expect(commandExists(process.execPath)).toBe(true);
    expect(commandExists('definitely-not-a-real-binary-xyz')).toBe(false);
    expect(commandExists('')).toBe(false);
  });

  it('no configured servers is a pass with an optional note', () => {
    const check = checkMcpServers([]);
    expect(check.status).toBe('pass');
    expect(check.message).toMatch(/none/i);
    expect(check.message).toMatch(/optional/i);
  });

  it('reachable servers pass and are named', () => {
    const check = checkMcpServers([nodeServer('echo'), nodeServer('fs')]);
    expect(check.status).toBe('pass');
    expect(check.message).toContain('echo');
    expect(check.message).toContain('fs');
  });

  it('unreachable commands warn with the server and command named, plus a fix', () => {
    const check = checkMcpServers([nodeServer('echo'), missingServer('ghost')]);
    expect(check.status).toBe('warn');
    expect(check.message).toContain('ghost');
    expect(check.message).toContain('no-such-binary-ghost');
    expect(check.message).not.toContain('echo');
    expect(check.fix).toMatch(/mcp/i);
  });

  it('a mix reports only the unreachable ones', () => {
    const check = checkMcpServers([nodeServer('good'), missingServer('bad1'), missingServer('bad2')]);
    expect(check.status).toBe('warn');
    expect(check.message).toContain('bad1');
    expect(check.message).toContain('bad2');
    expect(check.message).not.toContain('good');
  });
});

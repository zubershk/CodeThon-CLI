import type { CommandResult } from '@codethon/shared-types';
import { loadMcpServers, type McpServerConfig } from '../mcp/mcp-config';
import { McpToolManager } from '../mcp/mcp-manager';

/**
 * `ct mcp list|test` (#new): inspect the user's MCP servers and probe
 * their tools without starting a run. The connector is injectable so
 * tests never spawn real servers.
 */

export function summarizeMcpServers(servers: McpServerConfig[]): string[] {
  if (servers.length === 0) {
    return ['No MCP servers configured. Add stdio servers to ~/.codethon/mcp.json (see README "MCP servers").'];
  }
  return servers.map((server) => {
    const invocation = [server.command, ...(server.args ?? [])].join(' ');
    return `- ${server.name}: ${invocation}  (permission: ${server.permission ?? 'ask'})`;
  });
}

export interface McpCommandOptions {
  homeDir?: string;
  /** Test seam: probe servers without spawning them. */
  connect?: (servers: McpServerConfig[]) => Promise<{ tools: string[]; warnings: string[] }>;
}

async function connectReal(servers: McpServerConfig[]): Promise<{ tools: string[]; warnings: string[] }> {
  const manager = new McpToolManager(servers);
  try {
    await manager.start();
    return { tools: manager.definitions().map((definition) => definition.name), warnings: [...manager.warnings] };
  } finally {
    await manager.dispose();
  }
}

export async function mcpCommand(
  action?: string,
  name?: string,
  options: McpCommandOptions = {},
): Promise<CommandResult> {
  const normalized = (action ?? 'list').trim().toLowerCase();
  const servers = loadMcpServers(options.homeDir, () => {});

  if (normalized === 'list') {
    return {
      success: true,
      message: summarizeMcpServers(servers).join('\n'),
      data: { servers: servers.map((server) => server.name) },
    };
  }

  if (normalized === 'test') {
    const selected = name ? servers.filter((server) => server.name === name) : servers;
    if (name && selected.length === 0) {
      return {
        success: false,
        message: `Unknown MCP server "${name}". Configured: ${servers.map((s) => s.name).join(', ') || '(none)'}`,
      };
    }
    if (selected.length === 0) {
      return { success: false, message: 'No MCP servers configured to test.' };
    }
    const connect = options.connect ?? connectReal;
    const { tools, warnings } = await connect(selected);
    const lines = [
      `Tested ${selected.map((s) => s.name).join(', ')}:`,
      tools.length > 0 ? `Tools: ${tools.join(', ')}` : 'Tools: (none)',
      ...warnings,
    ];
    return {
      success: warnings.length === 0,
      message: lines.join('\n'),
      data: { tested: selected.map((server) => server.name), tools, warnings },
    };
  }

  return { success: false, message: `Usage: ct mcp [list|test] [server] (got "${action}")` };
}

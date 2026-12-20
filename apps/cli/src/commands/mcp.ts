import fs from 'fs';
import type { CommandResult } from '@codethon/shared-types';
import { loadMcpServers, mcpConfigPath, type McpServerConfig } from '../mcp/mcp-config';
import { McpToolManager } from '../mcp/mcp-manager';
import { getCodeThonHome } from '../utils/home';
import { resolvePicker, type Picker } from '../utils/picker';

/**
 * `ct mcp list|test|add|remove` (#new): inspect, probe, and edit the
 * user's MCP servers without hand-writing ~/.codethon/mcp.json. The
 * connector is injectable so tests never spawn real servers.
 */

export function summarizeMcpServers(servers: McpServerConfig[], configPath: string = mcpConfigPath()): string[] {
  if (servers.length === 0) {
    return [`No MCP servers configured. Add stdio servers to ${configPath} (see README "MCP servers").`];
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
  /** `add` inputs, validated by mcpCommand (env pairs stay raw KEY=VALUE). */
  add?: { command?: string; args?: string[]; envPairs?: string[]; permission?: string };
  /** `remove` without a name: pick interactively (tests inject; TTY defaults). */
  select?: Picker;
}

const PERMISSIONS: readonly string[] = ['allow', 'ask', 'deny'];
const ENV_PAIR = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s;

/** Read + minimally validate the config file for a write operation. */
function readConfigForWrite(
  homeDir: string,
): { ok: true; doc: Record<string, unknown>; servers: Record<string, unknown> } | { ok: false; error: string } {
  const file = mcpConfigPath(homeDir);
  if (!fs.existsSync(file)) return { ok: true, doc: {}, servers: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    return {
      ok: false,
      error: `${file} could not be parsed (${err instanceof Error ? err.message : String(err)}); fix or delete it first`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: `${file} is not a JSON object; fix or delete it first` };
  }
  const doc = parsed as Record<string, unknown>;
  const servers = doc.mcpServers;
  if (servers === undefined) return { ok: true, doc, servers: {} };
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) {
    return { ok: false, error: `${file} has a non-object "mcpServers"; fix or delete it first` };
  }
  return { ok: true, doc, servers: servers as Record<string, unknown> };
}

function writeConfig(homeDir: string, doc: Record<string, unknown>): void {
  fs.mkdirSync(homeDir, { recursive: true });
  fs.writeFileSync(mcpConfigPath(homeDir), `${JSON.stringify(doc, null, 2)}\n`, 'utf-8');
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
      message: summarizeMcpServers(servers, mcpConfigPath(getHome(options))).join('\n'),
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

  if (normalized === 'add') {
    if (!name)
      return {
        success: false,
        message:
          'Usage: ct mcp add <name> [--env KEY=VALUE] [--permission allow|ask|deny] -- <command> [args...] (options before --; args after -- belong to the server)',
      };
    const spec = options.add ?? {};
    const command = (spec.command ?? '').trim();
    if (!command) {
      return {
        success: false,
        message: `Missing server command. Usage: ct mcp add ${name} [--env KEY=VALUE] [--permission allow|ask|deny] -- <command> [args...]`,
      };
    }
    const permission = (spec.permission ?? 'ask').trim().toLowerCase();
    if (!PERMISSIONS.includes(permission)) {
      return { success: false, message: `Invalid permission "${spec.permission}". Use: ${PERMISSIONS.join('|')}` };
    }
    const env: Record<string, string> = {};
    for (const pair of spec.envPairs ?? []) {
      const match = ENV_PAIR.exec(pair);
      if (!match) return { success: false, message: `Invalid --env "${pair}". Use KEY=VALUE (e.g. TOKEN=abc).` };
      env[match[1]] = match[2];
    }
    const existing = readConfigForWrite(getHome(options));
    if (!existing.ok) return { success: false, message: existing.error };
    if (existing.servers[name]) {
      return {
        success: false,
        message: `MCP server "${name}" already exists. Remove it first with: ct mcp remove ${name}`,
      };
    }
    existing.servers[name] = {
      command,
      args: (spec.args ?? []).filter((arg) => typeof arg === 'string' && arg.length > 0),
      ...(Object.keys(env).length > 0 ? { env } : {}),
      permission,
    };
    writeConfig(getHome(options), { ...existing.doc, mcpServers: existing.servers });
    return {
      success: true,
      message: `Added MCP server "${name}" (${[command, ...(spec.args ?? [])].join(' ')}, permission: ${permission}). Probe it with: ct mcp test ${name}`,
      data: { name, permission },
    };
  }

  if (normalized === 'remove') {
    let target = name;
    if (!target) {
      // No name: pick from the configured servers (interactive terminals only).
      const picker = resolvePicker(options.select);
      if (servers.length === 0) return { success: false, message: 'No MCP servers configured to remove.' };
      if (!picker) return { success: false, message: 'Usage: ct mcp remove <name>' };
      target = await picker(
        'Remove which MCP server?',
        servers.map((server) => ({ name: server.name, value: server.name })),
      );
      if (!target) return { success: false, message: 'Cancelled.' };
    }
    const existing = readConfigForWrite(getHome(options));
    if (!existing.ok) return { success: false, message: existing.error };
    if (!existing.servers[target]) {
      const names = Object.keys(existing.servers);
      return {
        success: false,
        message: `Unknown MCP server "${target}". Configured: ${names.join(', ') || '(none)'}`,
      };
    }
    delete existing.servers[target];
    writeConfig(getHome(options), { ...existing.doc, mcpServers: existing.servers });
    return { success: true, message: `Removed MCP server "${target}".`, data: { removed: target } };
  }

  return {
    success: false,
    message: `Usage: ct mcp [list|test|add|remove] [name] -- <command> [args...] (got "${action}")`,
  };
}

function getHome(options: McpCommandOptions): string {
  return options.homeDir ?? getCodeThonHome();
}

import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from '../utils/home';

/**
 * MCP server configuration (P4-02, #122): user-level `mcp.json` under
 * CODETHON_HOME — `{ "mcpServers": { name: {command, args?, env?,
 * permission?} } }`. Project-level config is deliberately not loaded
 * in v1: auto-spawning commands from repo files would be an RCE
 * surface. Stdio transport only (HTTP/SSE deferred).
 */

export type McpPermission = 'allow' | 'ask' | 'deny';

export interface McpServerConfig {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  permission: McpPermission;
}

export function mcpConfigPath(homeDir: string = getCodeThonHome()): string {
  return path.join(homeDir, 'mcp.json');
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** Load + validate MCP servers. Bad file/entries warn and degrade to fewer/zero servers — never throws. */
export function loadMcpServers(
  homeDir: string = getCodeThonHome(),
  warn: (msg: string) => void = (msg) => console.error(`[codethon] warning: ${msg}`),
): McpServerConfig[] {
  const file = mcpConfigPath(homeDir);
  if (!fs.existsSync(file)) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  } catch (err) {
    warn(`could not parse ${file} (${err instanceof Error ? err.message : String(err)}); no MCP servers loaded`);
    return [];
  }
  const servers = isRecord(parsed) && isRecord(parsed.mcpServers) ? parsed.mcpServers : null;
  if (!servers) {
    warn(`${file} has no "mcpServers" object; no MCP servers loaded`);
    return [];
  }
  const out: McpServerConfig[] = [];
  for (const [name, raw] of Object.entries(servers)) {
    if (!isRecord(raw) || typeof raw.command !== 'string' || !raw.command.trim()) {
      warn(`MCP server "${name}" skipped: missing/invalid command`);
      continue;
    }
    const args = Array.isArray(raw.args) ? (raw.args.filter((a) => typeof a === 'string') as string[]) : [];
    const env: Record<string, string> = {};
    if (isRecord(raw.env)) {
      for (const [k, v] of Object.entries(raw.env)) {
        if (typeof v === 'string') env[k] = v;
      }
    }
    const permission: McpPermission = raw.permission === 'allow' || raw.permission === 'deny' ? raw.permission : 'ask';
    out.push({ name, command: raw.command, args, env, permission });
  }
  return out;
}

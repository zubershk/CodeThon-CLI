import crypto from 'crypto';
import type { ToolDefinition } from '../llm/providers/index';
import type { ApprovalPort } from '../utils/approval-port';
import { McpClient, type McpClientOptions } from './mcp-client';
import type { McpServerConfig } from './mcp-config';

/**
 * MCP tool manager (P4-02, #122): owns one McpClient per configured
 * server, exposes namespaced tool definitions (`mcp_<server>_<tool>`)
 * to the ToolExecutor, and enforces per-server permissions through
 * the shared ApprovalPort. A server that fails to start degrades to
 * a recorded warning — the run continues without its tools.
 */

export function sanitizeToolPart(s: string): string {
  return s.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function namespacedToolName(server: string, tool: string): string {
  const ns = `mcp_${sanitizeToolPart(server)}_${sanitizeToolPart(tool)}`;
  if (ns.length <= 64) return ns;
  const suffix = crypto.createHash('sha256').update(ns).digest('hex').slice(0, 6);
  return `${ns.slice(0, 57)}_${suffix}`;
}

export interface McpCallOutcome {
  output: string;
  error?: string;
}

interface Route {
  client: McpClient;
  serverName: string;
  toolName: string;
  readOnly: boolean;
  destructive: boolean;
}

export class McpToolManager {
  readonly warnings: string[] = [];
  private readonly clients = new Map<string, McpClient>();
  private startPromise: Promise<void> | null = null;
  private readonly approvalPort?: ApprovalPort;
  private readonly clientOptions?: McpClientOptions;

  constructor(
    readonly servers: McpServerConfig[],
    options: { approvalPort?: ApprovalPort; clientOptions?: McpClientOptions } = {},
  ) {
    this.approvalPort = options.approvalPort;
    this.clientOptions = options.clientOptions;
  }

  /** Start all servers (idempotent). Individual failures become warnings. */
  start(): Promise<void> {
    if (!this.startPromise) {
      this.startPromise = this.startAll().catch(() => {
        /* warnings captured per-server */
      });
    }
    return this.startPromise;
  }

  private async startAll(): Promise<void> {
    await Promise.allSettled(
      this.servers.map(async (server) => {
        const client = new McpClient(server, this.clientOptions);
        this.clients.set(server.name, client);
        try {
          await client.start();
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          this.warnings.push(`MCP server "${server.name}" unavailable: ${message}`);
        }
      }),
    );
  }

  private routes(): Map<string, Route> {
    const routes = new Map<string, Route>();
    for (const client of this.clients.values()) {
      if (client.state !== 'ready') continue;
      for (const tool of client.tools) {
        const annotations = (tool.annotations ?? {}) as Record<string, unknown>;
        routes.set(namespacedToolName(client.config.name, tool.name), {
          client,
          serverName: client.config.name,
          toolName: tool.name,
          readOnly: annotations.readOnlyHint === true,
          destructive: annotations.destructiveHint === true,
        });
      }
    }
    return routes;
  }

  hasTool(namespaced: string): boolean {
    return this.routes().has(namespaced);
  }

  isParallelSafe(namespaced: string): boolean {
    return this.routes().get(namespaced)?.readOnly ?? false;
  }

  /** Provider tool definitions for every currently-ready server tool. */
  definitions(): ToolDefinition[] {
    const defs: ToolDefinition[] = [];
    for (const [ns, route] of this.routes()) {
      const tool = route.client.tools.find((t) => namespacedToolName(route.serverName, t.name) === ns);
      const schema =
        tool?.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
          ? tool.inputSchema
          : { type: 'object', properties: {} };
      defs.push({
        name: ns,
        description: `[MCP:${route.serverName}] ${tool?.description ?? route.toolName}`,
        parameters: schema as ToolDefinition['parameters'],
      });
    }
    return defs;
  }

  async call(
    namespaced: string,
    args: Record<string, unknown>,
    callId: string,
    signal?: AbortSignal,
  ): Promise<McpCallOutcome> {
    const route = this.routes().get(namespaced);
    if (!route) {
      // Server may be reconnecting: give it one bounded chance via ensureConnected path in callTool.
      const known = [...this.clients.values()].find((c) =>
        c.tools.some((t) => namespacedToolName(c.config.name, t.name) === namespaced),
      );
      if (!known) return { output: '', error: `Unknown MCP tool: ${namespaced}` };
      try {
        await known.ensureConnected();
      } catch (err) {
        return { output: '', error: err instanceof Error ? err.message : String(err) };
      }
      return this.callOn(known, namespaced, args, callId, signal);
    }
    return this.callOn(route.client, namespaced, args, callId, signal);
  }

  private async callOn(
    client: McpClient,
    namespaced: string,
    args: Record<string, unknown>,
    callId: string,
    signal?: AbortSignal,
  ): Promise<McpCallOutcome> {
    const { permission } = client.config;
    const toolName = namespaced.slice(`mcp_${sanitizeToolPart(client.config.name)}_`.length);
    if (signal?.aborted) return { output: '', error: 'Cancelled before MCP call' };
    if (permission === 'deny') {
      return { output: '', error: `MCP server "${client.config.name}" is denied by config (permission: deny)` };
    }
    if (permission === 'ask') {
      if (!this.approvalPort) {
        return {
          output: '',
          error: `MCP server "${client.config.name}" requires approval but no approval port is configured`,
        };
      }
      const route = this.routes().get(namespaced);
      const approved = await this.approvalPort.request(
        {
          id: callId,
          tool: namespaced,
          permission: 'network',
          risk: route?.destructive ? 'high' : 'medium',
          command: `${client.config.name}/${toolName}`,
          description: `MCP tool ${namespaced}`,
          details: `Server: ${client.config.name}\nTool: ${toolName}`,
        },
        signal,
      );
      if (!approved) {
        return { output: '', error: `MCP tool ${namespaced} rejected by user (server permission: ask)` };
      }
    }
    try {
      const result = await client.callTool(toolName, args);
      if (result.isError) return { output: result.output, error: result.output || `MCP tool ${namespaced} failed` };
      return { output: result.output };
    } catch (err) {
      return { output: '', error: err instanceof Error ? err.message : String(err) };
    }
  }

  async dispose(): Promise<void> {
    await Promise.allSettled([...this.clients.values()].map((c) => c.dispose()));
    this.clients.clear();
    this.startPromise = null;
  }
}

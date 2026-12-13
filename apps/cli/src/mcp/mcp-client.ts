import { spawn, type ChildProcessWithoutNullStreams } from 'child_process';
import { sanitizeEnv } from '../utils/env';
import { CODETHON_VERSION } from '../utils/version';
import type { McpServerConfig } from './mcp-config';

/**
 * Minimal MCP stdio client (P4-02, #122): NDJSON JSON-RPC 2.0 over a
 * spawned child process — initialize handshake, tools/list (cached,
 * cursor-paginated), tools/call, ping, bounded reconnect with
 * backoff, graceful dispose. No shell: command+args spawn directly
 * with a `sanitizeEnv()`-filtered environment plus per-server extras.
 * Server stderr is kept as a bounded diagnostic tail, never merged
 * into tool output.
 */

export interface McpToolInfo {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: Record<string, unknown>;
}

export interface McpCallResult {
  output: string;
  isError: boolean;
}

export type McpClientState = 'idle' | 'connecting' | 'ready' | 'reconnecting' | 'failed' | 'disposed';

const MAX_OUTPUT_CHARS = 20_000;
const STDERR_TAIL_CHARS = 8_000;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface McpClientOptions {
  connectTimeoutMs?: number;
  callTimeoutMs?: number;
  maxReconnectAttempts?: number;
  reconnectBaseDelayMs?: number;
  /** Tool-result cap override from layered config (#152); default 20000. */
  maxOutputChars?: number;
}

export class McpClient {
  readonly config: McpServerConfig;
  state: McpClientState = 'idle';
  lastError: Error | null = null;
  tools: McpToolInfo[] = [];

  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private readyPromise: Promise<void> | null = null;
  private reconnectAttempts = 0;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stderrTail = '';
  private readonly connectTimeoutMs: number;
  private readonly callTimeoutMs: number;
  private readonly maxReconnectAttempts: number;
  private readonly reconnectBaseDelayMs: number;
  private readonly maxOutputChars: number;

  constructor(config: McpServerConfig, options: McpClientOptions = {}) {
    this.config = config;
    this.connectTimeoutMs = options.connectTimeoutMs ?? 15_000;
    this.callTimeoutMs = options.callTimeoutMs ?? 60_000;
    this.maxReconnectAttempts = options.maxReconnectAttempts ?? 5;
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 250;
    this.maxOutputChars = options.maxOutputChars ?? MAX_OUTPUT_CHARS;
  }

  stderrDiagnostics(): string {
    return this.stderrTail;
  }

  isRunning(): boolean {
    return this.state === 'ready' || this.state === 'connecting' || this.state === 'reconnecting';
  }

  /** Start (idempotent): spawn + initialize + tools/list. Resolves when ready; rejects when failed. */
  start(): Promise<void> {
    if (!this.readyPromise) {
      this.readyPromise = this.connect().catch((err) => {
        this.state = 'failed';
        this.lastError = err instanceof Error ? err : new Error(String(err));
        throw this.lastError;
      });
    }
    return this.readyPromise;
  }

  /** Wait for ready (triggering reconnect completion when in progress). */
  async ensureConnected(timeoutMs = this.connectTimeoutMs): Promise<void> {
    if (this.state === 'ready') return;
    if (this.state === 'disposed') throw new Error(`MCP server "${this.config.name}" is disposed`);
    if (this.state === 'failed' && this.lastError) throw this.lastError;
    const ready = this.start();
    await Promise.race([
      ready,
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(`timed out waiting for MCP server "${this.config.name}"`)), timeoutMs),
      ),
    ]);
  }

  private async connect(): Promise<void> {
    this.state = 'connecting';
    this.spawnChild();
    await this.request(
      'initialize',
      {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'codethon-cli', version: CODETHON_VERSION },
      },
      this.connectTimeoutMs,
    );
    this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.tools = await this.listAllTools();
    this.reconnectAttempts = 0;
    this.state = 'ready';
  }

  private spawnChild(): void {
    const child = spawn(this.config.command, this.config.args, {
      env: { ...sanitizeEnv(), ...this.config.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
    });
    this.child = child;
    child.stdin.on('error', () => {
      /* surfaced via exit/request paths */
    });
    child.stdout.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr.setEncoding('utf-8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-STDERR_TAIL_CHARS);
    });
    child.on('error', (err) => this.onProcessGone(err));
    child.on('exit', (code, signal) => {
      this.onProcessGone(
        new Error(
          `MCP server "${this.config.name}" exited (code ${code ?? 'null'}${signal ? `, signal ${signal}` : ''})`,
        ),
      );
    });
  }

  private onProcessGone(err: Error): void {
    this.lastError = err;
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(err);
    }
    this.pending.clear();
    if (this.child) {
      this.child = null;
    }
    if (this.state === 'disposed' || this.state === 'failed') return;
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      this.state = 'failed';
      this.readyPromise = null;
      return;
    }
    this.state = 'reconnecting';
    this.readyPromise = null;
    const delay = Math.min(this.reconnectBaseDelayMs * 2 ** this.reconnectAttempts, 5_000);
    this.reconnectAttempts++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.state === 'disposed') return;
      this.start().catch(() => {
        /* state handled in connect/catch */
      });
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private onStdout(chunk: string): void {
    this.buffer += chunk;
    let idx = this.buffer.indexOf('\n');
    while (idx >= 0) {
      const line = this.buffer.slice(0, idx).trim();
      this.buffer = this.buffer.slice(idx + 1);
      if (line) this.onMessage(line);
      idx = this.buffer.indexOf('\n');
    }
  }

  private onMessage(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return; // Non-JSON noise on stdout: ignore (protocol stream should be pure JSON-RPC).
    }
    const id = typeof msg.id === 'number' ? msg.id : null;
    if (id !== null && this.pending.has(id)) {
      const pending = this.pending.get(id)!;
      this.pending.delete(id);
      clearTimeout(pending.timer);
      const error = msg.error as { message?: string; code?: number } | undefined;
      if (error) {
        pending.reject(
          new Error(
            `MCP server "${this.config.name}" error ${error.code ?? ''}: ${error.message ?? 'unknown error'}`.trim(),
          ),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }
    // Incoming server→client request we don't implement: answer -32601.
    if (id !== null && typeof msg.method === 'string') {
      this.send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${msg.method}` },
      });
    }
    // Notifications: ignore.
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.child?.stdin.writable) return;
    this.child.stdin.write(`${JSON.stringify(payload)}\n`);
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = this.callTimeoutMs): Promise<unknown> {
    if (!this.child) return Promise.reject(new Error(`MCP server "${this.config.name}" is not running`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request ${method} to "${this.config.name}" timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params?: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) });
  }

  private async listAllTools(): Promise<McpToolInfo[]> {
    const tools: McpToolInfo[] = [];
    let cursor: string | undefined;
    do {
      const result = (await this.request('tools/list', cursor ? { cursor } : {}, this.connectTimeoutMs)) as {
        tools?: McpToolInfo[];
        nextCursor?: string;
      };
      if (Array.isArray(result.tools)) tools.push(...result.tools);
      cursor = typeof result.nextCursor === 'string' && result.nextCursor ? result.nextCursor : undefined;
    } while (cursor);
    return tools;
  }

  async ping(): Promise<boolean> {
    try {
      await this.ensureConnected();
      await this.request('ping', {}, 5_000);
      return true;
    } catch {
      return false;
    }
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<McpCallResult> {
    await this.ensureConnected();
    const result = (await this.request('tools/call', { name, arguments: args })) as {
      content?: Array<{ type?: string; text?: string }>;
      structuredContent?: unknown;
      isError?: boolean;
    };
    const parts: string[] = [];
    if (Array.isArray(result.content)) {
      for (const item of result.content) {
        if (item?.type === 'text' && typeof item.text === 'string') parts.push(item.text);
      }
    }
    if (result.structuredContent !== undefined) {
      parts.push(JSON.stringify(result.structuredContent));
    }
    let output = parts.join('\n');
    if (output.length > this.maxOutputChars) {
      output = `${output.slice(0, this.maxOutputChars)}\n…[truncated ${output.length - this.maxOutputChars} chars]`;
    }
    return { output, isError: result.isError === true };
  }

  async dispose(): Promise<void> {
    this.state = 'disposed';
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`MCP server "${this.config.name}" disposed`));
    }
    this.pending.clear();
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      this.notify('shutdown');
    } catch {
      /* already gone */
    }
    try {
      child.stdin.end();
    } catch {
      /* ignore */
    }
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
    try {
      child.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    await Promise.race([
      exited,
      new Promise<void>((resolve) => {
        const t = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            /* ignore */
          }
          resolve();
        }, 2_000);
        t.unref?.();
      }),
    ]);
  }
}

import type { ToolCall, ToolResult } from './tools';
import { loadLayeredConfig } from '../utils/layered-config';
import path from 'path';

/** A plugin contributes tools and/or lifecycle hooks to ToolExecutor.      */
export interface Plugin {
  name: string;
  version?: string;
  enabled?: boolean;
  /** Tools provided by this plugin, keyed by tool name. A plugin tool with
   *  the same name as a built-in takes precedence over the built-in.       */
  tools?: Record<string, (call: ToolCall) => Promise<ToolResult>>;
  hooks?: PluginHooks;
  onLoad?: () => void | Promise<void>;
}

/** All lifecycle hooks a plugin can implement. Hooks return void unless
 *  noted; returning a value replaces/defaults the result where documented.
 *
 *  Session lifecycle (3): onSessionStart, onSessionComplete, onSessionFail
 *  Message lifecycle (2): onMessageCreate, onMessageUpdate
 *  Tool lifecycle (4): beforeToolExecute, afterToolExecute, onToolCallStart,
 *                      onToolCallComplete, onToolError
 *  Permission lifecycle (3): onPermissionRequest, onPermissionGrant,
 *                            onPermissionDeny
 *  TUI lifecycle (2): onPromptAppend, onCommandExecute
 *  Steering lifecycle (2): onSteeringQueue, onSteeringInject
 *  LLM lifecycle (3): onModelCallStart, onModelCallComplete, onModelCallError
 *  Checkpoint lifecycle (2): onCheckpointCreate, onCheckpointRestore
 *  Approval lifecycle (3): onApprovalRequest, onApprovalGrant, onApprovalDeny
 *  Command lifecycle (2): onCommandStart, onCommandComplete
 *  Error lifecycle (1): onError
 *  Total: 26 hooks
 */
export interface PluginHooks {
  // ─── Session lifecycle ──────────────────────────────────────────────
  onSessionStart?: (session: { sessionId: string; projectKey: string; goal?: string }) => void | Promise<void>;
  onSessionComplete?: (session: {
    sessionId: string;
    success: boolean;
    summary?: string;
    elapsedMs?: number;
  }) => void | Promise<void>;
  onSessionFail?: (session: { sessionId: string; error: string; elapsedMs?: number }) => void | Promise<void>;

  // ─── Message lifecycle ──────────────────────────────────────────────
  onMessageCreate?: (message: {
    messageId: string;
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string;
  }) => void | Promise<void>;
  onMessageUpdate?: (message: { messageId: string; content: string }) => void | Promise<void>;

  // ─── Tool lifecycle ─────────────────────────────────────────────────
  /** Return `{ skip: true, result }` to short-circuit; `{ skip: false }`
   *  or `undefined` to proceed to normal dispatch. */
  beforeToolExecute?: (call: ToolCall) => { skip: true; result: ToolResult } | { skip: false } | undefined;
  afterToolExecute?: (call: ToolCall, result: ToolResult) => Promise<ToolResult> | ToolResult;
  onToolCallStart?: (call: ToolCall) => void | Promise<void>;
  onToolCallComplete?: (call: ToolCall, result: ToolResult) => void | Promise<void>;
  onToolError?: (call: ToolCall, error: string) => void | Promise<void>;

  // ─── Permission lifecycle ───────────────────────────────────────────
  /** Return 'allow', 'deny', 'ask', or undefined to defer. */
  onPermissionRequest?: (request: {
    tool: string;
    args: Record<string, unknown>;
  }) => 'allow' | 'deny' | 'ask' | undefined;
  onPermissionGrant?: (request: { tool: string }) => void | Promise<void>;
  onPermissionDeny?: (request: { tool: string; reason: string }) => void | Promise<void>;

  // ─── TUI lifecycle ──────────────────────────────────────────────────
  onPromptAppend?: (text: string) => void | Promise<void>;
  onCommandExecute?: (command: string, args: string[]) => void | Promise<void>;

  // ─── Steering lifecycle ─────────────────────────────────────────────
  onSteeringQueue?: (text: string) => void | Promise<void>;
  onSteeringInject?: (text: string) => void | Promise<void>;

  // ─── LLM lifecycle ──────────────────────────────────────────────────
  onModelCallStart?: (request: { model: string; provider: string; messageCount: number }) => void | Promise<void>;
  onModelCallComplete?: (response: {
    model: string;
    provider: string;
    tokenCount?: number;
    elapsedMs?: number;
  }) => void | Promise<void>;
  onModelCallError?: (request: { model: string; provider: string; error: string }) => void | Promise<void>;

  // ─── Checkpoint lifecycle ───────────────────────────────────────────
  onCheckpointCreate?: (checkpoint: {
    checkpointId: string;
    sessionId: string;
    iteration: number;
  }) => void | Promise<void>;
  onCheckpointRestore?: (checkpoint: {
    checkpointId: string;
    sessionId: string;
    iteration: number;
  }) => void | Promise<void>;

  // ─── Approval lifecycle ─────────────────────────────────────────────
  onApprovalRequest?: (request: { tool: string; description: string }) => 'approve' | 'reject' | 'ask' | undefined;
  onApprovalGrant?: (request: { tool: string }) => void | Promise<void>;
  onApprovalDeny?: (request: { tool: string; reason: string }) => void | Promise<void>;

  // ─── Command lifecycle ──────────────────────────────────────────────
  onCommandStart?: (command: { name: string; args: string[] }) => void | Promise<void>;
  onCommandComplete?: (command: {
    name: string;
    args: string[];
    success: boolean;
    elapsedMs?: number;
  }) => void | Promise<void>;

  // ─── Error lifecycle ────────────────────────────────────────────────
  onError?: (error: Error, context: string) => void | Promise<void>;
}

export interface PluginConfigEntry {
  name: string;
  path: string; // module path, resolved relative to baseDir
  enabled?: boolean;
}

function isPluginConfigEntry(v: unknown): v is PluginConfigEntry {
  return (
    !!v &&
    typeof v === 'object' &&
    !Array.isArray(v) &&
    typeof (v as PluginConfigEntry).name === 'string' &&
    typeof (v as PluginConfigEntry).path === 'string'
  );
}

/** Load + instantiate plugins from config entries. Each module's default
 *  export must be a `Plugin` (or a factory returning one). Bad modules are
 *  skipped with a warning — one broken plugin never breaks the CLI.       */
export async function loadPlugins(entries: unknown[], baseDir: string): Promise<Plugin[]> {
  const plugins: Plugin[] = [];
  for (const entry of entries) {
    if (!isPluginConfigEntry(entry)) continue;
    if (entry.enabled === false) continue;
    let mod: { default?: Plugin };
    try {
      const resolved = path.isAbsolute(entry.path) ? entry.path : path.resolve(baseDir, entry.path);
      mod = (await import(resolved)) as { default?: Plugin };
    } catch (e) {
      console.error(
        `[codethon] plugin "${entry.name}": failed to load "${entry.path}": ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      continue;
    }
    const plugin = (mod.default ?? mod) as Plugin | undefined;
    if (!plugin || typeof plugin !== 'object') continue;
    if (plugin.onLoad) {
      try {
        await plugin.onLoad();
      } catch {
        // onLoad failures don't break loading.
      }
    }
    plugins.push(plugin);
  }
  return plugins;
}

/** Load every plugin declared in the layered `codethon.jsonc` for `projectRoot`
 *  (`plugins` section). Paths resolve relative to `projectRoot`. Safe to call
 *  repeatedly; results are not cached so config changes are picked up.      */
export async function loadProjectPlugins(projectRoot: string): Promise<Plugin[]> {
  const { config } = loadLayeredConfig({ cwd: projectRoot });
  const entries = config?.plugins;
  if (!Array.isArray(entries) || entries.length === 0) return [];
  return loadPlugins(entries, projectRoot);
}

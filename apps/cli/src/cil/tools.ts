import fs from 'fs';
import path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import { createContext, runInContext } from 'node:vm';
import { randomUUID } from 'crypto';
import { sanitizeEnv } from '../utils/env';
import { applySandbox, resolveSandboxMode } from '../utils/sandbox';
import { buildFileDiffApproval } from '../utils/approval';
import type { ApprovalPort } from '../utils/approval-port';
import { createDefaultApprovalPort } from '../utils/approval-rules';
import type { McpToolManager } from '../mcp/mcp-manager';
import { formatFileAfterEdit, type FormatterConfig } from '../utils/formatters';
import { diagnosticsAuto, formatIssueSummary, loadDiagnosticsSection, runDiagnostics } from '../utils/diagnostics';
import { getFormatterConfig } from '../utils/config';
import type { AgentOrchestrator } from './agent-orchestrator';
import { createWorktree, listWorktrees, removeWorktree } from '../utils/worktrees';

/** LLM-supplied command timeouts are untrusted input: default 30s, clamp to [1s, 300s]. */
export function clampCommandTimeout(value: unknown): number {
  const n = typeof value === 'number' ? value : Number.NaN;
  if (!Number.isFinite(n)) return 30_000;
  return Math.min(Math.max(n, 1_000), 300_000);
}

export interface ToolCall {
  id: string;
  tool: string;
  args: Record<string, any>;
}

export interface ToolResult {
  id: string;
  tool: string;
  output: string;
  error?: string;
  elapsed?: number;
  /** Image parts produced by media reads (#200); attached to the tool message for vision models. */
  images?: MessageImagePart[];
}

const IMAGE_MEDIA_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

/** Image media type by file extension (#200), or undefined for non-images. */
export function mediaTypeForPath(filePath: string): string | undefined {
  return IMAGE_MEDIA_TYPES[path.extname(filePath).toLowerCase()];
}

const SKIP_DIRS = new Set([
  'node_modules',
  '.pnpm',
  '.yarn',
  '.npm',
  '.git',
  '.svn',
  '.hg',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.output',
  'target',
  'bin',
  'obj',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.cache',
  '.pytest_cache',
  '.mypy_cache',
  'coverage',
  '.nyc_output',
  '.turbo',
  '.nx',
  '.vscode',
  '.idea',
]);
const MAX_FILE_SIZE = 500_000; // 500KB

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

/** Secret-bearing paths the agent must never read (content is withheld entirely). `.env.example`/`.env.sample` stay readable. */
export function isSecretRelPath(relPosix: string): boolean {
  const segments = toPosix(relPosix).toLowerCase().split('/').filter(Boolean);
  const base = segments[segments.length - 1] || '';
  if (base === '.env.example' || base === '.env.sample') return false;
  if (base === '.env' || base.startsWith('.env.')) return true;
  if (segments.includes('.codethon')) return true;
  if (base === '.npmrc' || base === '.netrc' || base === '.git-credentials') return true;
  if (/^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.|$)/.test(base)) return true;
  if (/\.(pem|key|p12|pfx|keystore)$/.test(base)) return true;
  return /(secret|credential|token|private[-_]?key)/.test(base);
}

/** Paths whose writes always require approval, even outside --ask mode. */
export function isProtectedRelPath(relPosix: string): boolean {
  const segments = toPosix(relPosix).toLowerCase().split('/').filter(Boolean);
  const base = segments[segments.length - 1] || '';
  if (segments[0] === '.git') return true;
  if (toPosix(relPosix).toLowerCase().startsWith('.github/workflows/')) return true;
  if (['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', '.npmrc'].includes(base)) return true;
  if (base === '.env' || base.startsWith('.env.')) return true;
  return false;
}

import { isAllowedBinary, BLOCKED_PATTERNS } from '../security/policy';
import {
  MAX_IMAGE_BYTES,
  type ToolDefinition as ProviderToolDefinition,
  type MessageImagePart,
} from '../llm/providers/index';
import type { Plugin } from './plugins';

const REQUIRED_PARAMS: Record<string, string[]> = {
  read_file: ['path'],
  write_file: ['path', 'content'],
  search_files: ['pattern'],
  grep_search: ['pattern'],
  list_directory: ['path'],
  web_search: ['query'],
  crawl_url: ['url'],
  run_command: ['command'],
  command_status: [],
  edit_file: ['path', 'oldString', 'newString'],
  todo_write: ['todos'],
  ask_user: ['question'],
  question: ['questions'],
  task: ['prompt'],
  diagnostics: [],
  patch: ['patchText'],
  execute: ['code'],
  agent_message: ['name', 'message'],
  blackboard_write: ['key', 'value'],
  blackboard_read: [],
  worktree_create: ['name'],
  worktree_list: [],
  worktree_remove: [],
};

/** TOOL_DEFINITIONS shapes converted to proper JSON-Schema tool definitions for provider-native tool calling. */
export function toProviderToolDefinitions(): ProviderToolDefinition[] {
  return TOOL_DEFINITIONS.map((def) => ({
    name: def.name,
    description: def.description,
    parameters: {
      type: 'object',
      properties: def.parameters,
      required: REQUIRED_PARAMS[def.name] ?? [],
    },
  }));
}
export type ToolPermission = 'read' | 'write' | 'execute' | 'network' | 'interaction';

export interface ToolRegistration extends ToolDef {
  label: string;
  permission: ToolPermission;
  parallelSafe: boolean;
}

const TOOL_METADATA: Record<string, { label: string; permission: ToolPermission; parallelSafe: boolean }> = {
  read_file: { label: 'read file', permission: 'read', parallelSafe: true },
  write_file: { label: 'write file', permission: 'write', parallelSafe: false },
  edit_file: { label: 'edit file', permission: 'write', parallelSafe: false },
  search_files: { label: 'file search', permission: 'read', parallelSafe: true },
  grep_search: { label: 'code search', permission: 'read', parallelSafe: true },
  list_directory: { label: 'project scan', permission: 'read', parallelSafe: true },
  web_search: { label: 'web search', permission: 'network', parallelSafe: true },
  crawl_url: { label: 'web page read', permission: 'network', parallelSafe: true },
  run_command: { label: 'command', permission: 'execute', parallelSafe: false },
  command_status: { label: 'command status', permission: 'execute', parallelSafe: true },
  todo_write: { label: 'todo update', permission: 'write', parallelSafe: false },
  todo_read: { label: 'todo list', permission: 'read', parallelSafe: true },
  ask_user: { label: 'ask user', permission: 'interaction', parallelSafe: false },
  question: { label: 'question', permission: 'interaction', parallelSafe: false },
  task: { label: 'subagent', permission: 'interaction', parallelSafe: true },
  task_status: { label: 'subagent status', permission: 'interaction', parallelSafe: true },
  diagnostics: { label: 'diagnostics', permission: 'execute', parallelSafe: false },
  patch: { label: 'patch files', permission: 'write', parallelSafe: false },
  execute: { label: 'execute JS', permission: 'interaction', parallelSafe: false },
  agent_message: { label: 'agent message', permission: 'interaction', parallelSafe: false },
  blackboard_write: { label: 'blackboard write', permission: 'write', parallelSafe: true },
  blackboard_read: { label: 'blackboard read', permission: 'read', parallelSafe: true },
  worktree_create: { label: 'worktree create', permission: 'write', parallelSafe: false },
  worktree_list: { label: 'worktree list', permission: 'read', parallelSafe: true },
  worktree_remove: { label: 'worktree remove', permission: 'write', parallelSafe: false },
};

/** One file operation from a parsed patch (#197). */
export type PatchOperation =
  | { type: 'add'; path: string; content: string }
  | { type: 'update'; path: string; hunks: Array<{ oldText: string; newText: string }>; moveTo?: string }
  | { type: 'delete'; path: string };

/**
 * Parse a GPT-style patch (#197): `*** Begin Patch` … `*** End Patch` with
 * Add File (+lines), Update File (@@ hunks of context/-removed/+added),
 * and Delete File sections. Throws with a precise message on malformed
 * input; callers validate file state before applying anything.
 */
export function parsePatch(patchText: string): PatchOperation[] {
  if (typeof patchText !== 'string') throw new Error('patchText must be a string');
  const lines = patchText.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line));
  let idx = 0;
  while (idx < lines.length && lines[idx].trim() === '') idx++;
  if (lines[idx]?.trim() !== '*** Begin Patch') {
    throw new Error('malformed patch: missing "*** Begin Patch" header');
  }
  idx++;
  const ops: PatchOperation[] = [];
  while (idx < lines.length) {
    const trimmed = lines[idx].trim();
    if (trimmed === '') {
      idx++;
      continue;
    }
    if (trimmed === '*** End Patch') {
      idx++;
      break;
    }
    const section = /^\*\*\* (Add File|Update File|Delete File):\s*(.+?)\s*$/.exec(trimmed);
    if (!section) throw new Error(`unknown patch section: ${trimmed}`);
    const kind = section[1];
    const filePath = section[2];
    idx++;
    if (kind === 'Add File') {
      const contentLines: string[] = [];
      while (idx < lines.length && !lines[idx].startsWith('*** ')) {
        const line = lines[idx];
        if (line.startsWith('+')) contentLines.push(line.slice(1));
        else if (line === '') contentLines.push('');
        else throw new Error(`malformed Add File line for ${filePath}: expected "+" prefix`);
        idx++;
      }
      ops.push({ type: 'add', path: filePath, content: contentLines.length > 0 ? `${contentLines.join('\n')}\n` : '' });
    } else if (kind === 'Delete File') {
      ops.push({ type: 'delete', path: filePath });
    } else {
      const hunks: Array<{ oldText: string; newText: string }> = [];
      let moveTo: string | undefined;
      let oldLines: string[] | null = null;
      let newLines: string[] | null = null;
      const flushHunk = (): void => {
        if (oldLines) hunks.push({ oldText: oldLines.join('\n'), newText: (newLines ?? []).join('\n') });
      };
      while (idx < lines.length) {
        const line = lines[idx];
        // Move directive belongs to this section (it starts with ***).
        if (line.startsWith('*** Move to:')) {
          moveTo = line.slice('*** Move to:'.length).trim();
          if (!moveTo) throw new Error(`Update File for ${filePath}: empty Move to target`);
          idx++;
          continue;
        }
        if (line.startsWith('*** ')) break;
        if (line.startsWith('@@')) {
          flushHunk();
          oldLines = [];
          newLines = [];
          idx++;
          continue;
        }
        if (oldLines === null || newLines === null) {
          oldLines = [];
          newLines = [];
        }
        if (line.startsWith('-')) oldLines.push(line.slice(1));
        else if (line.startsWith('+')) newLines.push(line.slice(1));
        else if (line.startsWith(' ')) {
          oldLines.push(line.slice(1));
          newLines.push(line.slice(1));
        } else {
          oldLines.push(line);
          newLines.push(line);
        }
        idx++;
      }
      flushHunk();
      if (hunks.length === 0 && !moveTo) throw new Error(`Update File for ${filePath} has no hunks`);
      ops.push({ type: 'update', path: filePath, hunks, ...(moveTo ? { moveTo } : {}) });
    }
  }
  if (ops.length === 0) throw new Error('malformed patch: no file operations');
  return ops;
}

// Worktree path helpers live in utils/worktrees (shared with the
// `ct worktree` CLI); re-exported here for existing importers.
export { canonicalPath, isValidWorktreeName, parseWorktreeList, samePath } from '../utils/worktrees';
export type { WorktreeInfo } from '../utils/worktrees';
import { TOOL_DEFINITIONS, type ToolDef } from './tool-definitions';
export { TOOL_DEFINITIONS };
export type { ToolDef };

/** Subagent delegation request (#123), handled by the injected runner. */
export interface TaskRequest {
  prompt: string;
  title?: string;
  maxIterations?: number;
  /** Markdown agent preset name (#150). */
  agent?: string;
  /** Background launch (#167): runner returns a running handle immediately. */
  background?: boolean;
  /** Registered git worktree path to root the child in (#199); validated by the loop. */
  workdir?: string;
  /** Supervisor agent name (#219): registers with the orchestrator instead of running inline. */
  name?: string;
  /** Supervisor dependencies (#219): this agent starts once these settle. */
  dependsOn?: string[];
}

/** Background-subagent status query (#167), handled by the injected status runner. */
export interface TaskStatusRequest {
  sessionId?: string;
  cancel?: boolean;
  /** Supervisor agent name (#new): with cancel, cancels it; otherwise reports it. */
  agent?: string;
}

export type TaskStatusRunner = (req: TaskStatusRequest) => Promise<Record<string, unknown>>;

/** Background command completion notice (#196), injected by the agent loop. */
export interface BackgroundCommandDoneInfo {
  commandId: string;
  command: string;
  status: 'completed' | 'failed';
  exitCode: number | null;
}

export type BackgroundCommandDoneHandler = (info: BackgroundCommandDoneInfo) => void;

interface SpawnedCommand {
  proc: ChildProcess;
  stdout: string;
  stderr: string;
  overflow: boolean;
  done: Promise<{ code: number | null; error?: Error }>;
}

interface BackgroundCommandEntry {
  commandId: string;
  command: string;
  spawned: SpawnedCommand;
  status: 'running' | 'completed' | 'failed';
  exitCode: number | null;
  cancelRequested: boolean;
  completionNotified: boolean;
  startedAt: number;
}

/** Runs a subagent and returns structured evidence (JSON-serializable). */
export type TaskRunner = (req: TaskRequest) => Promise<Record<string, unknown>>;

/** Every registered tool: definition + label + permission + parallelism metadata. */
export function listToolRegistrations(): ToolRegistration[] {
  return TOOL_DEFINITIONS.map((def) => ({
    ...def,
    ...(TOOL_METADATA[def.name] ?? { label: def.name, permission: 'read' as ToolPermission, parallelSafe: false }),
  }));
}

export function getToolRegistration(name: string): ToolRegistration | undefined {
  return listToolRegistrations().find((r) => r.name === name);
}

export function isParallelSafeTool(name: string): boolean {
  return TOOL_METADATA[name]?.parallelSafe ?? false;
}

export function getToolLabel(name: string): string {
  return TOOL_METADATA[name]?.label ?? name;
}

export interface TodoItem {
  content: string;
  status: 'pending' | 'in_progress' | 'completed';
}

export class ToolExecutor {
  /** Set by the agent loop so long-running commands can be aborted on cancel. */
  abortSignal?: AbortSignal;
  /**
   * Plan (read-only) mode (#198): write tools are denied outright and
   * run_command goes through approval even outside --ask mode.
   * Set by the agent loop when the active preset is read-only.
   */
  readOnly = false;
  private projectRoot: string;
  private fileHistory: Map<string, string> = new Map();
  private askMode: boolean;
  private dryRun: boolean;
  private todos: TodoItem[] = [];
  private readonly approvalPort: ApprovalPort;
  private readonly mcpManager?: McpToolManager;
  private readonly taskRunner?: TaskRunner;
  private readonly formatterConfig?: FormatterConfig | (() => FormatterConfig);
  private readonly diagnosticsConfig?: unknown;
  private readonly taskStatusRunner?: TaskStatusRunner;
  private readonly onBackgroundCommandDone?: BackgroundCommandDoneHandler;
  /** Lazily provides the loop's agent supervisor (#220) for messaging/blackboard tools. */
  private readonly getOrchestrator?: () => AgentOrchestrator;
  /** Background commands launched by this executor (#196), by commandId. */
  private readonly backgroundCommands = new Map<string, BackgroundCommandEntry>();
  /** Plugins contributing tools + lifecycle hooks (#288). */
  private readonly plugins: Plugin[];

  constructor(
    projectRoot: string,
    askMode = false,
    dryRun = false,
    approvalPort?: ApprovalPort,
    mcpManager?: McpToolManager,
    taskRunner?: TaskRunner,
    formatterConfig?: FormatterConfig | (() => FormatterConfig),
    diagnosticsConfig?: unknown,
    taskStatusRunner?: TaskStatusRunner,
    onBackgroundCommandDone?: BackgroundCommandDoneHandler,
    getOrchestrator?: () => AgentOrchestrator,
    plugins?: Plugin[],
  ) {
    this.projectRoot = path.resolve(projectRoot);
    this.askMode = askMode;
    this.dryRun = dryRun;
    this.approvalPort = approvalPort ?? createDefaultApprovalPort(this.projectRoot);
    this.mcpManager = mcpManager;
    this.taskRunner = taskRunner;
    this.formatterConfig = formatterConfig;
    this.diagnosticsConfig = diagnosticsConfig;
    this.taskStatusRunner = taskStatusRunner;
    this.onBackgroundCommandDone = onBackgroundCommandDone;
    this.getOrchestrator = getOrchestrator;
    this.plugins = plugins ?? [];
  }

  /** Supervisor for this run, or undefined when the loop has none (#220). */
  private orchestratorOrError(call: ToolCall): AgentOrchestrator | ToolResult {
    const orchestrator = this.getOrchestrator?.();
    if (orchestrator) return orchestrator;
    return {
      id: call.id,
      tool: call.tool,
      output: JSON.stringify({ ok: false, error: 'orchestration unavailable: no supervisor in this loop' }),
    };
  }

  private async agentMessageTool(call: ToolCall): Promise<ToolResult> {
    const name = this.stringArg(call, ['name']);
    const message = this.stringArg(call, ['message', 'text']);
    if (!name || !message) {
      return this.missingArg(call, 'name and message', '{"name":"child","message":"status?"}');
    }
    const orchestrator = this.orchestratorOrError(call);
    if (!('postMessage' in orchestrator)) return orchestrator;
    const result = orchestrator.postMessage(name, message, 'agent');
    return { id: call.id, tool: call.tool, output: JSON.stringify(result) };
  }

  private async blackboardWriteTool(call: ToolCall): Promise<ToolResult> {
    const key = this.stringArg(call, ['key']);
    const value = this.stringArg(call, ['value']);
    if (!key || !value) {
      return this.missingArg(call, 'key and value', '{"key":"schema","value":"users(id,email)"}');
    }
    const orchestrator = this.orchestratorOrError(call);
    if (!('blackboardSet' in orchestrator)) return orchestrator;
    const result = orchestrator.blackboardSet(key, value);
    return { id: call.id, tool: call.tool, output: JSON.stringify(result) };
  }

  private async blackboardReadTool(call: ToolCall): Promise<ToolResult> {
    const key = this.stringArg(call, ['key']);
    const orchestrator = this.orchestratorOrError(call);
    if (!('blackboardAll' in orchestrator)) return orchestrator;
    const output = key
      ? JSON.stringify({ key, value: orchestrator.blackboardGet(key) ?? null })
      : JSON.stringify({ notes: orchestrator.blackboardAll() });
    return { id: call.id, tool: call.tool, output };
  }

  /**
   * Raw `diagnostics` config section (#169): injected value/function
   * wins; otherwise the layered codethon.jsonc section for this
   * project (loaded fresh per use, like other layered keys).
   */
  private diagnosticsSection(): unknown {
    const injected =
      typeof this.diagnosticsConfig === 'function'
        ? (this.diagnosticsConfig as () => unknown)()
        : this.diagnosticsConfig;
    return injected !== undefined ? injected : loadDiagnosticsSection(this.projectRoot);
  }

  /**
   * Diagnostics auto-run (#169): only when `diagnostics.auto` is true
   * (default off). Never throws and never fails the write — outcomes
   * are a suffix note, like format-on-edit.
   */
  private async diagnosticsNote(filePath: string): Promise<string> {
    try {
      const section = this.diagnosticsSection();
      if (!diagnosticsAuto(section)) return '';
      const result = await runDiagnostics({
        cwd: this.projectRoot,
        filePath,
        config: section,
        signal: this.abortSignal,
      });
      if (!result.configured) return '';
      if (result.issues.length > 0) {
        const first = formatIssueSummary(result.issues[0]);
        return ` · diagnostics: ${result.issues.length} issue(s)${result.truncated ? '+' : ''} (${first})`;
      }
      if (result.checksRun.length > 0) return ' · diagnostics: clean';
      if (result.notes.length > 0) return ` (diagnostics: ${result.notes.join('; ')})`;
      return '';
    } catch {
      return '';
    }
  }

  /**
   * Format-on-edit (#129): run configured formatters after a write.
   * Never throws and never fails the write — outcomes are notes.
   */
  private async formatNote(filePath: string): Promise<string> {
    try {
      const config =
        typeof this.formatterConfig === 'function'
          ? (this.formatterConfig as () => FormatterConfig)()
          : (this.formatterConfig ?? getFormatterConfig());
      const outcome = await formatFileAfterEdit(filePath, config, {
        cwd: this.projectRoot,
        signal: this.abortSignal,
      });
      if (outcome.formattedBy) return ` · formatted with ${outcome.formattedBy}`;
      if (outcome.note) return ` (formatter: ${outcome.note})`;
      return '';
    } catch {
      return '';
    }
  }

  /** Static tool definitions plus any live MCP tools (#122). The `task`
   * definition is only advertised when a subagent runner is injected (#123). */
  getProviderToolDefinitions(): ProviderToolDefinition[] {
    const statics = toProviderToolDefinitions().filter(
      (d) => (d.name !== 'task' || !!this.taskRunner) && (d.name !== 'task_status' || !!this.taskStatusRunner),
    );
    return [...statics, ...(this.mcpManager?.definitions() ?? [])];
  }

  /** Static metadata, falling back to MCP annotations (readOnlyHint) for namespaced tools. */
  isParallelSafe(name: string): boolean {
    return isParallelSafeTool(name) || (this.mcpManager?.isParallelSafe(name) ?? false);
  }

  private handlers(): Record<string, (call: ToolCall) => Promise<ToolResult>> {
    return {
      read_file: (call) => this.readFile(call),
      write_file: (call) => this.writeFile(call),
      edit_file: (call) => this.editFile(call),
      search_files: (call) => this.searchFiles(call),
      grep_search: (call) => this.grepSearch(call),
      list_directory: (call) => this.listDir(call),
      run_command: (call) => this.runCommand(call),
      todo_write: (call) => this.writeTodos(call),
      todo_read: (call) => this.readTodos(call),
      ask_user: (call) => this.askUser(call),
      question: (call) => this.questionTool(call),
      task: (call) => this.taskTool(call),
      task_status: (call) => this.taskStatusTool(call),
      diagnostics: (call) => this.diagnosticsTool(call),
      patch: (call) => this.patchTool(call),
      execute: (call) => this.executeTool(call),
      agent_message: (call) => this.agentMessageTool(call),
      blackboard_write: (call) => this.blackboardWriteTool(call),
      blackboard_read: (call) => this.blackboardReadTool(call),
      worktree_create: (call) => this.worktreeCreate(call),
      worktree_list: (call) => this.worktreeList(call),
      worktree_remove: (call) => this.worktreeRemove(call),
      command_status: (call) => this.commandStatusTool(call),
      web_search: async (call) => ({
        id: call.id,
        tool: call.tool,
        output: '',
        error: 'web_search is handled by the agent loop, not the executor',
      }),
      crawl_url: async (call) => ({
        id: call.id,
        tool: call.tool,
        output: '',
        error: 'crawl_url is handled by the agent loop, not the executor',
      }),
    };
  }

  async execute(call: ToolCall): Promise<ToolResult> {
    try {
      // Plan mode (#198): file-writing tools are denied before dispatch.
      if (
        this.readOnly &&
        (call.tool === 'write_file' ||
          call.tool === 'edit_file' ||
          call.tool === 'patch' ||
          call.tool === 'worktree_create' ||
          call.tool === 'worktree_remove')
      ) {
        return {
          id: call.id,
          tool: call.tool,
          output: '',
          error: `${call.tool} denied: agent is in plan (read-only) mode`,
        };
      }
      // #288: plugin before-tool hooks — first skip wins.
      for (const plugin of this.plugins) {
        if (plugin.enabled === false) continue;
        const verdict = await plugin.hooks?.beforeToolExecute?.(call);
        if (verdict?.skip) {
          return (
            verdict.result ?? { id: call.id, tool: call.tool, output: '', error: `plugin ${plugin.name} skipped tool` }
          );
        }
      }

      // Fire onToolCallStart hook (#333).
      await this.fireOnToolCallStart(call);

      // Plugin-provided tools override built-ins (#288).
      let handler =
        this.plugins.find((p) => p.enabled !== false && p.tools?.[call.tool])?.tools?.[call.tool] ??
        this.handlers()[call.tool];
      if (handler) {
        const result = await handler(call);
        await this.fireOnToolCallComplete(call, result);
        return await this.applyAfterHooks(call, result);
      }

      // Dynamic MCP tools (#122): namespaced mcp_<server>_<tool>,
      // dispatched through the manager (per-server permission +
      // ApprovalPort enforced there).
      if (this.mcpManager && call.tool.startsWith('mcp_')) {
        const outcome = await this.mcpManager.call(call.tool, call.args ?? {}, call.id, this.abortSignal);
        const result = {
          id: call.id,
          tool: call.tool,
          output: outcome.output,
          ...(outcome.error ? { error: outcome.error } : {}),
        };
        if (outcome.error) {
          await this.fireOnToolError(call, outcome.error);
        } else {
          await this.fireOnToolCallComplete(call, result);
        }
        return await this.applyAfterHooks(call, result);
      }
      const errorResult = {
        id: call.id,
        tool: call.tool,
        output: '',
        error: `Unknown tool: ${call.tool}`,
      };
      await this.fireOnToolError(call, errorResult.error);
      return await this.applyAfterHooks(call, errorResult);
    } catch (e: any) {
      await this.fireOnToolError(call, e.message);
      return { id: call.id, tool: call.tool, output: '', error: e.message };
    }
  }

  /** Run plugin after-tool hooks in reverse registration order. (#288) */
  private async applyAfterHooks(call: ToolCall, result: ToolResult): Promise<ToolResult> {
    for (let i = this.plugins.length - 1; i >= 0; i--) {
      const plugin = this.plugins[i];
      if (plugin.enabled === false) continue;
      result = (await plugin.hooks?.afterToolExecute?.(call, result)) ?? result;
    }
    return result;
  }

  // ─── Plugin hook firing methods (#333) ──────────────────────────────

  /** Fire onToolCallStart for all enabled plugins. */
  private async fireOnToolCallStart(call: ToolCall): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onToolCallStart?.(call);
      } catch {
        // Plugin hook failures don't break tool execution.
      }
    }
  }

  /** Fire onToolCallComplete for all enabled plugins. */
  private async fireOnToolCallComplete(call: ToolCall, result: ToolResult): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onToolCallComplete?.(call, result);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onToolError for all enabled plugins. */
  private async fireOnToolError(call: ToolCall, error: string): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onToolError?.(call, error);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onSessionStart for all enabled plugins. */
  async fireOnSessionStart(session: { sessionId: string; projectKey: string; goal?: string }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onSessionStart?.(session);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onSessionComplete for all enabled plugins. */
  async fireOnSessionComplete(session: {
    sessionId: string;
    success: boolean;
    summary?: string;
    elapsedMs?: number;
  }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onSessionComplete?.(session);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onSessionFail for all enabled plugins. */
  async fireOnSessionFail(session: { sessionId: string; error: string; elapsedMs?: number }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onSessionFail?.(session);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onMessageCreate for all enabled plugins. */
  async fireOnMessageCreate(message: {
    messageId: string;
    role: 'user' | 'assistant' | 'system' | 'tool';
    content: string;
  }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onMessageCreate?.(message);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onMessageUpdate for all enabled plugins. */
  async fireOnMessageUpdate(message: { messageId: string; content: string }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onMessageUpdate?.(message);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onPermissionRequest for all enabled plugins. Returns the first
   *  non-undefined verdict ('allow', 'deny', 'ask'), or undefined. */
  async fireOnPermissionRequest(request: {
    tool: string;
    args: Record<string, unknown>;
  }): Promise<'allow' | 'deny' | 'ask' | undefined> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        const verdict = await plugin.hooks?.onPermissionRequest?.(request);
        if (verdict) return verdict;
      } catch {
        /* ignore */
      }
    }
    return undefined;
  }

  /** Fire onPermissionGrant for all enabled plugins. */
  async fireOnPermissionGrant(request: { tool: string }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onPermissionGrant?.(request);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onPermissionDeny for all enabled plugins. */
  async fireOnPermissionDeny(request: { tool: string; reason: string }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onPermissionDeny?.(request);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onPromptAppend for all enabled plugins. */
  async fireOnPromptAppend(text: string): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onPromptAppend?.(text);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onCommandExecute for all enabled plugins. */
  async fireOnCommandExecute(command: string, args: string[]): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onCommandExecute?.(command, args);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onSteeringQueue for all enabled plugins. */
  async fireOnSteeringQueue(text: string): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onSteeringQueue?.(text);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onSteeringInject for all enabled plugins. */
  async fireOnSteeringInject(text: string): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onSteeringInject?.(text);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onModelCallStart for all enabled plugins. */
  async fireOnModelCallStart(request: { model: string; provider: string; messageCount: number }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onModelCallStart?.(request);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onModelCallComplete for all enabled plugins. */
  async fireOnModelCallComplete(response: {
    model: string;
    provider: string;
    tokenCount?: number;
    elapsedMs?: number;
  }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onModelCallComplete?.(response);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onModelCallError for all enabled plugins. */
  async fireOnModelCallError(request: { model: string; provider: string; error: string }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onModelCallError?.(request);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onCheckpointCreate for all enabled plugins. */
  async fireOnCheckpointCreate(checkpoint: {
    checkpointId: string;
    sessionId: string;
    iteration: number;
  }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onCheckpointCreate?.(checkpoint);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onCheckpointRestore for all enabled plugins. */
  async fireOnCheckpointRestore(checkpoint: {
    checkpointId: string;
    sessionId: string;
    iteration: number;
  }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onCheckpointRestore?.(checkpoint);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onApprovalRequest for all enabled plugins. Returns the first
   *  non-undefined verdict ('approve', 'reject', 'ask'), or undefined. */
  async fireOnApprovalRequest(request: {
    tool: string;
    description: string;
  }): Promise<'approve' | 'reject' | 'ask' | undefined> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        const verdict = await plugin.hooks?.onApprovalRequest?.(request);
        if (verdict) return verdict;
      } catch {
        /* ignore */
      }
    }
    return undefined;
  }

  /** Fire onApprovalGrant for all enabled plugins. */
  async fireOnApprovalGrant(request: { tool: string }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onApprovalGrant?.(request);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onApprovalDeny for all enabled plugins. */
  async fireOnApprovalDeny(request: { tool: string; reason: string }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onApprovalDeny?.(request);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onCommandStart for all enabled plugins. */
  async fireOnCommandStart(command: { name: string; args: string[] }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onCommandStart?.(command);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onCommandComplete for all enabled plugins. */
  async fireOnCommandComplete(command: {
    name: string;
    args: string[];
    success: boolean;
    elapsedMs?: number;
  }): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onCommandComplete?.(command);
      } catch {
        /* ignore */
      }
    }
  }

  /** Fire onError for all enabled plugins. */
  async fireOnError(error: Error, context: string): Promise<void> {
    for (const plugin of this.plugins) {
      if (plugin.enabled === false) continue;
      try {
        await plugin.hooks?.onError?.(error, context);
      } catch {
        /* ignore */
      }
    }
  }

  /** Replace the plugin set (used by the host after async plugin load). (#288) */
  setPlugins(plugins: Plugin[]): void {
    this.plugins.splice(0, this.plugins.length, ...plugins);
  }

  getProjectRoot(): string {
    return this.projectRoot;
  }

  /** Live session todo list (consumed by compaction summaries). */
  getTodos(): readonly TodoItem[] {
    return this.todos;
  }

  private stringArg(call: ToolCall, keys: string[], arrayKeys: string[] = []): string | null {
    const args = call.args || {};
    for (const key of keys) {
      const value = args[key];
      if (typeof value === 'string' && value.trim()) {
        return value.trim();
      }
    }

    for (const key of arrayKeys) {
      const value = args[key];
      if (!Array.isArray(value)) continue;
      const found = value.find((item): item is string => typeof item === 'string' && item.trim().length > 0);
      if (found) return found.trim();
    }

    return null;
  }

  private numberArg(call: ToolCall, key: string, fallback: number): number {
    const value = call.args?.[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
    if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
      return Number(value);
    }
    return fallback;
  }

  private missingArg(call: ToolCall, arg: string, example: string): ToolResult {
    return {
      id: call.id,
      tool: call.tool,
      output: '',
      error: `${call.tool} needs a ${arg}. Example: ${example}`,
    };
  }

  private resolvePath(relativePath: string): string {
    const resolved = path.resolve(this.projectRoot, relativePath);
    const relative = path.relative(this.projectRoot, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      throw new Error(`Path "${relativePath}" escapes project root`);
    }
    // Symlink-aware confinement: resolve the nearest existing ancestor and
    // re-check containment under the real project root, so a symlinked
    // directory/file inside the project cannot be used to escape it.
    let realRoot = this.projectRoot;
    try {
      realRoot = fs.realpathSync(this.projectRoot);
    } catch {
      return resolved;
    }
    const suffix: string[] = [];
    let ancestor = resolved;
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      suffix.unshift(path.basename(ancestor));
      ancestor = parent;
    }
    let realAncestor = ancestor;
    try {
      realAncestor = fs.realpathSync(ancestor);
    } catch {
      return resolved;
    }
    const realResolved = path.join(realAncestor, ...suffix);
    const realRelative = path.relative(realRoot, realResolved);
    if (realRelative === '..' || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative)) {
      throw new Error(`Path "${relativePath}" escapes project root`);
    }
    return realResolved;
  }

  private relForPolicyCheck(filePath: string): string {
    let root = this.projectRoot;
    try {
      root = fs.realpathSync(this.projectRoot);
    } catch {
      /* fall back to lexical root */
    }
    return toPosix(path.relative(root, filePath));
  }

  private async readFile(call: ToolCall): Promise<ToolResult> {
    const requestedPath = this.stringArg(call, ['path', 'file', 'filePath', 'filename', 'target'], ['paths', 'files']);
    if (!requestedPath) {
      return this.missingArg(call, 'file path', '{"path":"src/index.ts"}');
    }

    const filePath = this.resolvePath(requestedPath);
    if (isSecretRelPath(this.relForPolicyCheck(filePath))) {
      return {
        id: call.id,
        tool: call.tool,
        output: `Read denied: ${requestedPath} appears to be a secret-bearing file; its content is withheld.`,
        error: 'Access denied: secret-bearing files cannot be read by the agent',
      };
    }
    if (!fs.existsSync(filePath)) {
      return { id: call.id, tool: call.tool, output: '', error: `File not found: ${requestedPath}` };
    }
    const stat = fs.statSync(filePath);
    // Media reads (#200): images attach as vision parts (provider degrades
    // explicitly on non-vision models); PDFs are refused explicitly rather
    // than garbled; other binaries are refused by NUL sniff below.
    const mediaType = mediaTypeForPath(filePath);
    if (mediaType) {
      if (stat.size > MAX_IMAGE_BYTES) {
        return {
          id: call.id,
          tool: call.tool,
          output: '',
          error: `Image too large (${(stat.size / 1024).toFixed(0)}KB > ${MAX_IMAGE_BYTES / 1024 / 1024}MB limit)`,
        };
      }
      const data = fs.readFileSync(filePath).toString('base64');
      return {
        id: call.id,
        tool: call.tool,
        output: `${requestedPath} (image attached: ${mediaType}, ${Math.round(stat.size / 1024)}KB)`,
        images: [{ mediaType, data }],
      };
    }
    if (path.extname(filePath).toLowerCase() === '.pdf') {
      return {
        id: call.id,
        tool: call.tool,
        output: '',
        error: `PDF reading is not supported for ${requestedPath}: convert to text or extract pages as images first`,
      };
    }
    if (stat.size > MAX_FILE_SIZE) {
      return {
        id: call.id,
        tool: call.tool,
        output: '',
        error: `File too large (${(stat.size / 1024).toFixed(0)}KB > 500KB limit)`,
      };
    }
    const buffer = fs.readFileSync(filePath);
    if (buffer.subarray(0, 8192).includes(0)) {
      return {
        id: call.id,
        tool: call.tool,
        output: '',
        error: `Binary file refused: ${requestedPath} contains NUL bytes (not a text file)`,
      };
    }
    const content = buffer.toString('utf-8');
    const lines = content.split('\n');
    const offset = Math.max(1, Math.floor(this.numberArg(call, 'offset', 1)));
    const limitRaw =
      call.args?.limit !== undefined ? this.numberArg(call, 'limit', 200) : this.numberArg(call, 'maxLines', 200);
    const limit = Math.max(1, Math.floor(limitRaw));
    const startIdx = Math.min(offset - 1, lines.length);
    const visible = lines.slice(startIdx, startIdx + limit);
    const endIdx = startIdx + visible.length;
    const truncated = lines.length > endIdx;
    const display = visible.map((l, i) => `${(startIdx + i + 1).toString().padStart(4, ' ')}| ${l}`).join('\n');
    const note = truncated ? `\n... (${lines.length - endIdx} more lines, file has ${lines.length} total)` : '';
    return { id: call.id, tool: call.tool, output: `${requestedPath} (${lines.length} lines)\n${display}${note}` };
  }

  private async writeFile(call: ToolCall): Promise<ToolResult> {
    const requestedPath = this.stringArg(call, ['path', 'file', 'filePath', 'filename', 'target'], ['paths', 'files']);
    if (!requestedPath) {
      return this.missingArg(call, 'target file path', '{"path":"src/index.ts","content":"..."}');
    }
    if (typeof call.args?.content !== 'string') {
      return this.missingArg(call, 'file content string', '{"path":"src/index.ts","content":"..."}');
    }

    const filePath = this.resolvePath(requestedPath);
    const dir = path.dirname(filePath);

    if (this.dryRun) {
      const existing = fs.existsSync(filePath) ? ' (overwrite)' : '';
      return {
        id: call.id,
        tool: call.tool,
        output: `[DRY RUN] Would write ${requestedPath} (${call.args.content.length} bytes)${existing}`,
      };
    }

    const protectedPath = isProtectedRelPath(this.relForPolicyCheck(filePath));
    if (protectedPath || this.askMode) {
      const diff = buildFileDiffApproval(filePath, call.args.content);
      const approved = await this.approvalPort.request(
        {
          id: call.id,
          tool: 'write_file',
          permission: 'write',
          risk: diff.risk,
          targetPath: filePath,
          description: diff.description,
          details: diff.details,
          diffSummary: diff.diffSummary,
          diff: diff.diff,
        },
        this.abortSignal,
      );
      if (!approved) {
        return {
          id: call.id,
          tool: call.tool,
          output: '',
          error: protectedPath
            ? 'Write rejected: protected path requires approval'
            : 'Write rejected by user (--ask mode)',
        };
      }
    }

    const isEnvFile = path.basename(filePath) === '.env';
    if (isEnvFile) {
      const hasPlaceholder =
        /your[_-]?(api|key|secret|token)[_-]?here/i.test(call.args.content || '') ||
        call.args.content?.includes('your_nvidia_api_key_here');
      if (hasPlaceholder) {
        return {
          id: call.id,
          tool: call.tool,
          output: `Skipped .env (contains placeholder values — keys are already in environment)`,
          error: 'REJECTED: .env with placeholder keys. The environment is already configured.',
        };
      }
    }

    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    // Back up existing file for undo
    if (fs.existsSync(filePath)) {
      this.fileHistory.set(filePath, fs.readFileSync(filePath, 'utf-8'));
    }
    fs.writeFileSync(filePath, call.args.content, 'utf-8');
    const formatSuffix = await this.formatNote(filePath);
    const diagnosticsSuffix = await this.diagnosticsNote(filePath);
    return {
      id: call.id,
      tool: call.tool,
      output: `Wrote ${requestedPath} (${call.args.content.length} bytes)${formatSuffix}${diagnosticsSuffix}`,
    };
  }

  private async editFile(call: ToolCall): Promise<ToolResult> {
    const requestedPath = this.stringArg(call, ['path', 'file', 'filePath', 'filename', 'target']);
    if (!requestedPath) {
      return this.missingArg(call, 'target file path', '{"path":"src/index.ts","oldString":"...","newString":"..."}');
    }
    const oldString = typeof call.args?.oldString === 'string' ? call.args.oldString : null;
    const newString = typeof call.args?.newString === 'string' ? call.args.newString : null;
    if (oldString === null || oldString === '') {
      return this.missingArg(
        call,
        'oldString',
        '{"path":"src/index.ts","oldString":"exact text","newString":"replacement"}',
      );
    }
    if (newString === null) {
      return this.missingArg(
        call,
        'newString',
        '{"path":"src/index.ts","oldString":"exact text","newString":"replacement"}',
      );
    }

    const filePath = this.resolvePath(requestedPath);
    if (!fs.existsSync(filePath)) {
      return { id: call.id, tool: call.tool, output: '', error: `File not found: ${requestedPath}` };
    }
    const current = fs.readFileSync(filePath, 'utf-8');
    const occurrences = current.split(oldString).length - 1;
    if (occurrences === 0) {
      return { id: call.id, tool: call.tool, output: '', error: `oldString not found in ${requestedPath}` };
    }
    if (occurrences > 1) {
      return {
        id: call.id,
        tool: call.tool,
        output: '',
        error: `oldString occurs ${occurrences} times in ${requestedPath}; edit_file requires a unique match`,
      };
    }
    const proposed = current.replace(oldString, newString);

    if (this.dryRun) {
      return { id: call.id, tool: call.tool, output: `[DRY RUN] Would edit ${requestedPath} (1 replacement)` };
    }

    const protectedPath = isProtectedRelPath(this.relForPolicyCheck(filePath));
    if (protectedPath || this.askMode) {
      const diff = buildFileDiffApproval(filePath, proposed);
      const approved = await this.approvalPort.request(
        {
          id: call.id,
          tool: 'edit_file',
          permission: 'write',
          risk: diff.risk,
          targetPath: filePath,
          description: diff.description,
          details: diff.details,
          diffSummary: diff.diffSummary,
          diff: diff.diff,
        },
        this.abortSignal,
      );
      if (!approved) {
        return {
          id: call.id,
          tool: call.tool,
          output: '',
          error: protectedPath
            ? 'Edit rejected: protected path requires approval'
            : 'Edit rejected by user (--ask mode)',
        };
      }
    }

    this.fileHistory.set(filePath, current);
    fs.writeFileSync(filePath, proposed, 'utf-8');
    const formatSuffix = await this.formatNote(filePath);
    const diagnosticsSuffix = await this.diagnosticsNote(filePath);
    return {
      id: call.id,
      tool: call.tool,
      output: `Edited ${requestedPath} (1 replacement)${formatSuffix}${diagnosticsSuffix}`,
    };
  }

  /**
   * Multi-file patch (#197): parse → validate-plan every operation →
   * approve once → apply. Any validation failure aborts the whole
   * patch with nothing written (atomicity), mirroring edit_file's
   * unique-match rule per hunk.
   */
  private async patchTool(call: ToolCall): Promise<ToolResult> {
    const patchText = typeof call.args?.patchText === 'string' ? call.args.patchText : null;
    if (patchText === null || patchText.trim() === '') {
      return this.missingArg(
        call,
        'patchText string',
        '{"patchText":"*** Begin Patch\\n*** Add File: a.ts\\n+x\\n*** End Patch"}',
      );
    }
    let ops: PatchOperation[];
    try {
      ops = parsePatch(patchText);
    } catch (e: any) {
      return { id: call.id, tool: call.tool, output: '', error: e?.message || 'malformed patch' };
    }

    interface Planned {
      op: PatchOperation;
      filePath: string;
      proposed?: string;
      current?: string;
      /** Resolved rename target for Update File + Move to. */
      movePath?: string;
    }
    const planned: Planned[] = [];
    const seenPaths = new Set<string>();
    for (const op of ops) {
      const filePath = this.resolvePath(op.path);
      if (seenPaths.has(filePath)) {
        return { id: call.id, tool: call.tool, output: '', error: `duplicate path in patch: ${op.path}` };
      }
      seenPaths.add(filePath);
      if (op.type === 'add') {
        if (fs.existsSync(filePath)) {
          return { id: call.id, tool: call.tool, output: '', error: `Add File target already exists: ${op.path}` };
        }
        planned.push({ op, filePath, proposed: op.content });
      } else if (op.type === 'delete') {
        if (!fs.existsSync(filePath)) {
          return { id: call.id, tool: call.tool, output: '', error: `Delete File target not found: ${op.path}` };
        }
        planned.push({ op, filePath, current: fs.readFileSync(filePath, 'utf-8') });
      } else {
        if (!fs.existsSync(filePath)) {
          return { id: call.id, tool: call.tool, output: '', error: `File not found: ${op.path}` };
        }
        const current = fs.readFileSync(filePath, 'utf-8');
        let proposed = current;
        for (let h = 0; h < op.hunks.length; h++) {
          const { oldText, newText } = op.hunks[h];
          const occurrences = proposed.split(oldText).length - 1;
          if (occurrences === 0) {
            return {
              id: call.id,
              tool: call.tool,
              output: '',
              error: `Update File ${op.path} hunk ${h + 1}: old text not found`,
            };
          }
          if (occurrences > 1) {
            return {
              id: call.id,
              tool: call.tool,
              output: '',
              error: `Update File ${op.path} hunk ${h + 1}: old text occurs ${occurrences} times; patch hunks require a unique match`,
            };
          }
          proposed = proposed.replace(oldText, newText);
        }
        let movePath: string | undefined;
        if (op.moveTo) {
          movePath = this.resolvePath(op.moveTo);
          if (movePath === filePath) {
            movePath = undefined; // move onto itself: treat as a plain update
          } else if (fs.existsSync(movePath) || seenPaths.has(movePath)) {
            return { id: call.id, tool: call.tool, output: '', error: `Move target already exists: ${op.moveTo}` };
          } else {
            seenPaths.add(movePath);
          }
        }
        planned.push({ op, filePath, proposed, current, movePath });
      }
    }

    // .env placeholder guard (parity with write_file).
    for (const plannedOp of planned) {
      if (
        plannedOp.proposed !== undefined &&
        path.basename(plannedOp.filePath) === '.env' &&
        (/your[_-]?(api|key|secret|token)[_-]?here/i.test(plannedOp.proposed) ||
          plannedOp.proposed.includes('your_nvidia_api_key_here'))
      ) {
        return {
          id: call.id,
          tool: call.tool,
          output: '',
          error: 'REJECTED: patch would write .env with placeholder keys. The environment is already configured.',
        };
      }
    }

    const describeOps = planned
      .map((p) => {
        const marker = p.op.type === 'add' ? '+' : p.op.type === 'delete' ? '-' : '~';
        const moveTo = p.op.type === 'update' ? p.op.moveTo : undefined;
        const move = p.movePath ? `→${moveTo}` : '';
        return `${marker}${p.op.path}${move}`;
      })
      .join(' ');

    if (this.dryRun) {
      return { id: call.id, tool: call.tool, output: `[DRY RUN] Would apply patch: ${describeOps}` };
    }

    const needsApproval = this.askMode || planned.some((p) => isProtectedRelPath(this.relForPolicyCheck(p.filePath)));
    if (needsApproval) {
      const approved = await this.approvalPort.request(
        {
          id: call.id,
          tool: 'patch',
          permission: 'write',
          risk: 'medium',
          targetPath: planned[0].filePath,
          description: `Apply patch to ${planned.length} file(s): ${describeOps}`,
          details: planned.map((p) => `${p.op.type} ${p.op.path}`).join('\n'),
        },
        this.abortSignal,
      );
      if (!approved) {
        return {
          id: call.id,
          tool: call.tool,
          output: '',
          error: 'Patch rejected by user (--ask mode / protected path)',
        };
      }
    }

    const summaries: string[] = [];
    for (const plannedOp of planned) {
      if (plannedOp.op.type === 'delete') {
        this.fileHistory.set(plannedOp.filePath, plannedOp.current ?? '');
        fs.rmSync(plannedOp.filePath);
        summaries.push(`-${plannedOp.op.path} (deleted)`);
      } else {
        if (plannedOp.current !== undefined) this.fileHistory.set(plannedOp.filePath, plannedOp.current);
        const writePath = plannedOp.movePath ?? plannedOp.filePath;
        const dir = path.dirname(writePath);
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(writePath, plannedOp.proposed ?? '', 'utf-8');
        if (plannedOp.movePath) {
          fs.rmSync(plannedOp.filePath);
          const moveTo = plannedOp.op.type === 'update' ? plannedOp.op.moveTo : undefined;
          summaries.push(`~${plannedOp.op.path} → ${moveTo} (moved)`);
        } else {
          summaries.push(
            plannedOp.op.type === 'add' ? `+${plannedOp.op.path} (created)` : `~${plannedOp.op.path} (edited)`,
          );
        }
      }
    }
    let suffix = '';
    for (const plannedOp of planned) {
      if (plannedOp.op.type !== 'delete') {
        const notePath = plannedOp.movePath ?? plannedOp.filePath;
        suffix += await this.formatNote(notePath);
        suffix += await this.diagnosticsNote(notePath);
      }
    }
    return { id: call.id, tool: call.tool, output: `Patched: ${summaries.join(', ')}${suffix}` };
  }

  private async worktreeCreate(call: ToolCall): Promise<ToolResult> {
    const name = this.stringArg(call, ['name']) ?? '';
    const from = this.stringArg(call, ['from']) ?? undefined;
    const result = createWorktree(this.projectRoot, name, { from });
    return result.ok
      ? {
          id: call.id,
          tool: call.tool,
          output: JSON.stringify({
            success: true,
            name: result.name,
            path: result.path,
            branch: result.branch,
            ...(result.from ? { from: result.from } : {}),
          }),
        }
      : { id: call.id, tool: call.tool, output: '', error: result.error };
  }

  private async worktreeList(call: ToolCall): Promise<ToolResult> {
    const worktrees = listWorktrees(this.projectRoot);
    if (!worktrees) {
      return { id: call.id, tool: call.tool, output: '', error: 'git worktree list failed (not a git repository?)' };
    }
    return { id: call.id, tool: call.tool, output: JSON.stringify({ success: true, worktrees }) };
  }

  private async worktreeRemove(call: ToolCall): Promise<ToolResult> {
    const name = this.stringArg(call, ['name']) ?? '';
    const explicitPath = this.stringArg(call, ['path']) ?? '';
    const force = call.args?.force === true;
    const result = removeWorktree(this.projectRoot, {
      name: name || undefined,
      path: explicitPath || undefined,
      force,
    });
    return result.ok
      ? { id: call.id, tool: call.tool, output: JSON.stringify({ success: true, removed: result.removed }) }
      : { id: call.id, tool: call.tool, output: '', error: result.error };
  }

  /**
   * Code Mode execute (#202): runs JavaScript in a vm sandbox with only
   * `fetch` and `tools` available — no filesystem, imports, or timers.
   * Returns structured JSON; never mutates the conversation beyond its
   * output. Nested `tools.execute` calls are allowed (each is a fresh
   * sandbox; depth is the caller's responsibility).
   */
  private async executeTool(call: ToolCall): Promise<ToolResult> {
    const code = typeof call.args?.code === 'string' ? call.args.code.trim() : null;
    if (code === null || code === '') {
      return this.missingArg(call, 'code string', '{"code": "2 + 2"}');
    }
    const sandbox: Record<string, unknown> = {
      fetch: globalThis.fetch.bind(globalThis),
      tools: {
        execute: async (tc: any) => {
          const result = await this.execute(tc);
          return result.output ?? result.error ?? String(result);
        },
      },
    };
    createContext(sandbox);
    try {
      const fn = runInContext(`(async () => { 'use strict'; return await (${code}); })`, sandbox);
      const result = await fn();
      return { id: call.id, tool: call.tool, output: result === undefined ? 'undefined' : JSON.stringify(result) };
    } catch (e: any) {
      return {
        id: call.id,
        tool: call.tool,
        output: e?.message || String(e),
        error: e?.message || String(e),
      };
    }
  }

  private formatTodos(): string {
    if (this.todos.length === 0) return 'No todos.';
    return this.todos
      .map((todo) => {
        const mark = todo.status === 'completed' ? '[x]' : todo.status === 'in_progress' ? '[/]' : '[ ]';
        return `- ${mark} ${todo.content}`;
      })
      .join('\n');
  }

  private async writeTodos(call: ToolCall): Promise<ToolResult> {
    const raw = call.args?.todos;
    if (!Array.isArray(raw)) {
      return this.missingArg(call, 'todos array', '{"todos":[{"content":"task","status":"pending"}]}');
    }
    const todos: TodoItem[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const content =
        typeof (item as { content?: unknown }).content === 'string' ? (item as { content: string }).content : '';
      if (!content) continue;
      const statusRaw = (item as { status?: unknown }).status;
      const status: TodoItem['status'] =
        statusRaw === 'completed' || statusRaw === 'in_progress' ? statusRaw : 'pending';
      todos.push({ content, status });
    }
    this.todos = todos;
    return { id: call.id, tool: call.tool, output: `Todos updated (${todos.length} items):\n${this.formatTodos()}` };
  }

  private async readTodos(call: ToolCall): Promise<ToolResult> {
    return { id: call.id, tool: call.tool, output: this.formatTodos() };
  }

  private async askUser(call: ToolCall): Promise<ToolResult> {
    const question = this.stringArg(call, ['question', 'prompt', 'message']);
    if (!question) {
      return this.missingArg(call, 'question string', '{"question":"Which database should I use?"}');
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      return { id: call.id, tool: call.tool, output: '', error: 'ask_user unavailable in non-interactive mode' };
    }
    try {
      const { promptInput } = await import('../utils/prompt');
      const answer = await promptInput({ message: question });
      return { id: call.id, tool: call.tool, output: answer };
    } catch (e: any) {
      return {
        id: call.id,
        tool: call.tool,
        output: '',
        error: e?.name === 'PromptCancelledError' ? 'User cancelled the prompt' : e?.message || 'Prompt failed',
      };
    }
  }

  /**
   * Structured question (#195): header + labeled options (+ free-form on
   * single-select). Answers return as JSON so the model can branch on
   * exact labels instead of parsing prose. Validation failures are
   * structured JSON, never prompts.
   */
  private async questionTool(call: ToolCall): Promise<ToolResult> {
    const fail = (error: string): ToolResult => ({
      id: call.id,
      tool: call.tool,
      output: JSON.stringify({ success: false, error }),
    });
    const raw = (call.args as any)?.questions;
    if (!Array.isArray(raw) || raw.length === 0) {
      return fail('question requires a non-empty "questions" array');
    }
    interface QuestionSpec {
      header: string;
      question: string;
      options: Array<{ label: string; description?: string }>;
      multiple: boolean;
    }
    const specs: QuestionSpec[] = [];
    for (const entry of raw) {
      const header = typeof entry?.header === 'string' && entry.header.trim() ? entry.header.trim() : 'Question';
      const question = typeof entry?.question === 'string' ? entry.question.trim() : '';
      if (!question) return fail('every question requires non-empty "question" text');
      const optionsRaw = Array.isArray(entry?.options) ? entry.options : [];
      const options: QuestionSpec['options'] = [];
      for (const opt of optionsRaw) {
        const label = typeof opt?.label === 'string' ? opt.label.trim() : '';
        if (!label) return fail('every question option requires a non-empty "label"');
        const description =
          typeof opt?.description === 'string' && opt.description.trim() ? opt.description.trim() : undefined;
        options.push({ label, ...(description ? { description } : {}) });
      }
      if (options.length === 0) return fail('every question requires at least one option with a label');
      specs.push({ header, question, options, multiple: entry?.multiple === true });
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      return { id: call.id, tool: call.tool, output: '', error: 'question unavailable in non-interactive mode' };
    }
    try {
      const { promptInput, promptMultiSelect, promptSelect } = await import('../utils/prompt');
      const CUSTOM = '__custom_answer__';
      const answers: Array<{ header: string; question: string; selected: string[]; custom?: string }> = [];
      for (const spec of specs) {
        const choices = spec.options.map((opt) => ({
          name: opt.description ? `${opt.label} — ${opt.description}` : opt.label,
          value: opt.label,
        }));
        if (spec.multiple) {
          const selected = await promptMultiSelect({ message: spec.question, choices });
          answers.push({ header: spec.header, question: spec.question, selected: [...selected] });
        } else {
          const picked = await promptSelect({
            message: spec.question,
            choices: [...choices, { name: 'Type your own answer…', value: CUSTOM }],
          });
          if (picked === CUSTOM) {
            const custom = await promptInput({ message: spec.question });
            answers.push({ header: spec.header, question: spec.question, selected: [], custom });
          } else {
            answers.push({ header: spec.header, question: spec.question, selected: [picked] });
          }
        }
      }
      return { id: call.id, tool: call.tool, output: JSON.stringify({ success: true, answers }) };
    } catch (e: any) {
      return {
        id: call.id,
        tool: call.tool,
        output: '',
        error: e?.name === 'PromptCancelledError' ? 'User cancelled the prompt' : e?.message || 'Prompt failed',
      };
    }
  }

  /**
   * Subagent delegation (#123): the injected runner owns the child loop;
   * the executor only validates + shapes the structured JSON result.
   * Without a runner (nested child, non-loop callers) this is a clear
   * structured refusal — never a hang.
   */
  private async taskTool(call: ToolCall): Promise<ToolResult> {
    const prompt = this.stringArg(call, ['prompt']);
    if (!prompt) {
      return {
        id: call.id,
        tool: call.tool,
        output: JSON.stringify({ success: false, error: 'task requires a non-empty prompt' }),
      };
    }
    if (!this.taskRunner) {
      return {
        id: call.id,
        tool: call.tool,
        output: JSON.stringify({
          success: false,
          error: 'Subagent unavailable: depth limit reached (nested task calls are not allowed)',
        }),
      };
    }
    const title = this.stringArg(call, ['title']) ?? undefined;
    const agent = this.stringArg(call, ['agent']) ?? undefined;
    const maxIterations = typeof call.args?.maxIterations === 'number' ? call.args.maxIterations : undefined;
    const background = call.args?.background === true;
    const workdir =
      typeof call.args?.workdir === 'string' && call.args.workdir.trim() ? call.args.workdir.trim() : undefined;
    const name = typeof call.args?.name === 'string' && call.args.name.trim() ? call.args.name.trim() : undefined;
    const dependsOn = Array.isArray(call.args?.dependsOn)
      ? (call.args.dependsOn as unknown[]).filter((d): d is string => typeof d === 'string' && d.trim() !== '')
      : undefined;
    try {
      const result = await this.taskRunner({
        prompt,
        title,
        maxIterations,
        agent,
        background,
        workdir,
        name,
        dependsOn,
      });
      let output = JSON.stringify(result);
      if (output.length > 20_000) output = `${output.slice(0, 20_000)}…[truncated]`;
      return { id: call.id, tool: call.tool, output };
    } catch (e: any) {
      return {
        id: call.id,
        tool: call.tool,
        output: JSON.stringify({ success: false, error: e?.message || String(e) }),
      };
    }
  }

  /**
   * Background-subagent status (#167): delegated to the loop's
   * in-process registry. Without a status runner (nested child,
   * non-loop callers) this is the same structured refusal as task.
   */
  private async taskStatusTool(call: ToolCall): Promise<ToolResult> {
    if (!this.taskStatusRunner) {
      return {
        id: call.id,
        tool: call.tool,
        output: JSON.stringify({
          success: false,
          error: 'Subagent unavailable: depth limit reached (nested task calls are not allowed)',
        }),
      };
    }
    const sessionId = this.stringArg(call, ['sessionId']) ?? undefined;
    const agent = this.stringArg(call, ['agent']) ?? undefined;
    const cancel = call.args?.cancel === true;
    try {
      const result = await this.taskStatusRunner({ sessionId, cancel, agent });
      let output = JSON.stringify(result);
      if (output.length > 20_000) output = `${output.slice(0, 20_000)}…[truncated]`;
      return { id: call.id, tool: call.tool, output };
    } catch (e: any) {
      return {
        id: call.id,
        tool: call.tool,
        output: JSON.stringify({ success: false, error: e?.message || String(e) }),
      };
    }
  }

  /**
   * Diagnostics tool (#169): runs config-defined checks (policy-gated
   * argv, sanitized env) and returns structured issues as JSON.
   * Not-configured / denied / timed-out checkers are reported in
   * `notes`, never as a tool error; only a bad `path` argument errors.
   */
  private async diagnosticsTool(call: ToolCall): Promise<ToolResult> {
    const requestedPath = this.stringArg(call, ['path', 'file', 'filePath', 'filename', 'target']);
    let filePath: string | undefined;
    if (requestedPath) {
      const resolved = this.resolvePath(requestedPath);
      if (!fs.existsSync(resolved)) {
        return { id: call.id, tool: call.tool, output: '', error: `File not found: ${requestedPath}` };
      }
      if (!fs.statSync(resolved).isFile()) {
        return { id: call.id, tool: call.tool, output: '', error: `Path is not a file: ${requestedPath}` };
      }
      filePath = resolved;
    }
    if (this.dryRun) {
      return {
        id: call.id,
        tool: call.tool,
        output: `[DRY RUN] Would run diagnostics${filePath ? ` for ${requestedPath}` : ''} (no checker spawned)`,
      };
    }
    const section = this.diagnosticsSection();
    const result = await runDiagnostics({
      cwd: this.projectRoot,
      filePath,
      config: section,
      signal: this.abortSignal,
    });
    return { id: call.id, tool: call.tool, output: JSON.stringify(result, null, 2) };
  }

  private async searchFiles(call: ToolCall): Promise<ToolResult> {
    const pattern = this.stringArg(call, ['pattern', 'glob', 'query']);
    if (!pattern) {
      return this.missingArg(call, 'file search pattern', '{"pattern":"src/**/*.ts"}');
    }
    const maxResults = this.numberArg(call, 'maxResults', 30);
    const files: string[] = [];
    const maxDepth = 5;

    const walk = (dir: string, depth: number): void => {
      if (depth > maxDepth || files.length >= maxResults) return;
      try {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const e of entries) {
          if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
          const full = path.join(dir, e.name);
          const rel = path.relative(this.projectRoot, full).replace(/\\/g, '/');
          if (e.isDirectory()) {
            walk(full, depth + 1);
          } else {
            // Simple glob matching: support *, **, ?
            if (this.globMatch(rel, pattern)) {
              files.push(rel);
              if (files.length >= maxResults) return;
            }
          }
        }
      } catch {
        /* skip */
      }
    };

    walk(this.projectRoot, 0);
    const note = files.length >= maxResults ? `\n... (truncated at ${maxResults})` : '';
    return { id: call.id, tool: call.tool, output: `Found ${files.length} files:\n${files.join('\n')}${note}` };
  }

  private globMatch(filePath: string, pattern: string): boolean {
    // Simple glob: convert **/*.ts patterns to regex
    const escaped = pattern
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '___DOUBLESTAR___')
      .replace(/\*/g, '[^/]*')
      .replace(/___DOUBLESTAR___/g, '.*')
      .replace(/\?/g, '.');
    try {
      return new RegExp(`^${escaped}$`).test(filePath);
    } catch {
      return filePath.includes(pattern.replace(/\*/g, ''));
    }
  }

  private async grepSearch(call: ToolCall): Promise<ToolResult> {
    const pattern = this.stringArg(call, ['pattern', 'query', 'text']);
    if (!pattern) {
      return this.missingArg(call, 'search pattern', '{"pattern":"TODO","include":"*.ts"}');
    }
    const maxResults = this.numberArg(call, 'maxResults', 30);
    const include = this.stringArg(call, ['include', 'glob', 'files']) || '*';

    // Try ripgrep first
    let results = '';
    try {
      const rgResult = await this.runProcess(
        'rg',
        [
          '-n',
          pattern,
          '--glob',
          include,
          '--glob',
          '!node_modules',
          '--glob',
          '!.git',
          '--glob',
          '!.next',
          '--glob',
          '!dist',
          '--glob',
          '!.env',
          '--glob',
          '!.env.*',
          '--glob',
          '!**/*.pem',
          '--glob',
          '!**/*.key',
          '-m',
          '5',
        ],
        {
          cwd: this.projectRoot,
          timeout: 10000,
          shell: false,
        },
      );
      results = rgResult.stdout ?? '';
      if (rgResult.error) throw rgResult.error;
    } catch {
      // Fallback: manual grep using Node.js
      const matches: string[] = [];
      const walkDir = (dir: string): void => {
        if (matches.length >= maxResults) return;
        try {
          const entries = fs.readdirSync(dir, { withFileTypes: true });
          for (const e of entries) {
            if (e.name.startsWith('.') || SKIP_DIRS.has(e.name)) continue;
            const full = path.join(dir, e.name);
            const rel = path.relative(this.projectRoot, full).replace(/\\/g, '/');
            if (e.isDirectory()) {
              walkDir(full);
            } else if (this.globMatch(rel, include)) {
              try {
                const content = fs.readFileSync(full, 'utf-8');
                const lines = content.split('\n');
                for (let i = 0; i < lines.length; i++) {
                  try {
                    if (new RegExp(pattern, 'i').test(lines[i])) {
                      matches.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 120)}`);
                      if (matches.length >= maxResults) break;
                    }
                  } catch {
                    /* bad regex */
                  }
                }
              } catch {
                /* can't read */
              }
            }
          }
        } catch {
          /* skip */
        }
      };
      walkDir(this.projectRoot);
      results = matches.join('\n');
    }

    const lines = results.split('\n').filter(Boolean);
    const limited = lines.slice(0, maxResults);
    const note = lines.length > maxResults ? `\n... and ${lines.length - maxResults} more matches` : '';
    return { id: call.id, tool: call.tool, output: `${lines.length} matches:\n${limited.join('\n')}${note}` };
  }

  private async listDir(call: ToolCall): Promise<ToolResult> {
    const requestedPath = this.stringArg(call, ['path', 'dir', 'directory', 'target'], ['paths']) || '.';
    const dirPath = this.resolvePath(requestedPath);
    if (!fs.existsSync(dirPath)) {
      return { id: call.id, tool: call.tool, output: '', error: `Directory not found: ${requestedPath}` };
    }
    const depth = Math.min(this.numberArg(call, 'depth', 2), 3);
    const lines: string[] = [];
    function walk(dir: string, prefix = ''): void {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries = entries.filter((e) => !e.name.startsWith('.') && !SKIP_DIRS.has(e.name));
      for (let i = 0; i < entries.length; i++) {
        const e = entries[i];
        const isLast = i === entries.length - 1;
        const conn = isLast ? '\u2514\u2500\u2500 ' : '\u251C\u2500\u2500 ';
        lines.push(`${prefix}${conn}${e.name}${e.isDirectory() ? '/' : ''}`);
        if (e.isDirectory() && prefix.length / 4 < depth) {
          walk(path.join(dir, e.name), prefix + (isLast ? '    ' : '\u2502   '));
        }
      }
    }
    walk(dirPath);
    return { id: call.id, tool: call.tool, output: lines.join('\n') };
  }

  /** Spawn a child process with buffered output (1 MiB/stream cap) and a done promise. */
  private spawnCommand(
    bin: string,
    args: string[],
    opts: { cwd?: string; timeout?: number; shell?: boolean },
  ): SpawnedCommand {
    const proc = spawn(bin, args, {
      cwd: opts.cwd ?? this.projectRoot,
      timeout: opts.timeout,
      shell: opts.shell ?? false,
      env: sanitizeEnv(),
      signal: this.abortSignal,
      windowsHide: true,
    });
    const spawned: SpawnedCommand = {
      proc,
      stdout: '',
      stderr: '',
      overflow: false,
      done: undefined as unknown as SpawnedCommand['done'],
    };
    const append = (chunk: Buffer, current: string): string => {
      const next = current + chunk.toString('utf-8');
      if (next.length > 1024 * 1024) {
        spawned.overflow = true;
        proc.kill('SIGKILL');
      }
      return next;
    };
    proc.stdout?.on('data', (chunk) => {
      spawned.stdout = append(chunk as Buffer, spawned.stdout);
    });
    proc.stderr?.on('data', (chunk) => {
      spawned.stderr = append(chunk as Buffer, spawned.stderr);
    });
    spawned.done = new Promise((resolve) => {
      proc.on('error', (error) => resolve({ code: null, error }));
      proc.on('close', (code) =>
        resolve({
          code,
          ...(spawned.overflow ? { error: new Error('Output exceeded 1MB buffer') } : {}),
        }),
      );
    });
    return spawned;
  }

  /** Foreground process: spawn and await completion (existing semantics). */
  private async runProcess(
    bin: string,
    args: string[],
    opts: { cwd?: string; timeout?: number; shell?: boolean },
  ): Promise<{ stdout: string; stderr: string; code: number | null; error?: Error }> {
    const spawned = this.spawnCommand(bin, args, opts);
    const res = await spawned.done;
    return { stdout: spawned.stdout, stderr: spawned.stderr, code: res.code, error: res.error };
  }

  /** Launch a detached background command (#196); completion notifies once. */
  private launchBackgroundCommand(
    command: string,
    bin: string,
    args: string[],
    opts: { cwd?: string; timeout?: number; shell?: boolean },
  ): BackgroundCommandEntry {
    const spawned = this.spawnCommand(bin, args, opts);
    const entry: BackgroundCommandEntry = {
      commandId: `cmd-${randomUUID()}`,
      command,
      spawned,
      status: 'running',
      exitCode: null,
      cancelRequested: false,
      completionNotified: false,
      startedAt: Date.now(),
    };
    this.backgroundCommands.set(entry.commandId, entry);
    void spawned.done.then(({ code, error }) => {
      entry.exitCode = code;
      entry.status = !error && code === 0 ? 'completed' : 'failed';
      if (!entry.completionNotified) {
        entry.completionNotified = true;
        try {
          this.onBackgroundCommandDone?.({
            commandId: entry.commandId,
            command,
            status: entry.status,
            exitCode: code,
          });
        } catch {
          /* notification must never break the executor */
        }
      }
    });
    return entry;
  }

  private serializeBackgroundCommand(entry: BackgroundCommandEntry): Record<string, unknown> {
    const tail = (value: string): string => (value.length > 8000 ? value.slice(-8000) : value);
    return {
      commandId: entry.commandId,
      command: entry.command,
      status: entry.status,
      ...(entry.exitCode !== null ? { exitCode: entry.exitCode } : {}),
      ...(entry.cancelRequested ? { cancelRequested: true } : {}),
      stdoutTail: tail(entry.spawned.stdout),
      stderrTail: tail(entry.spawned.stderr),
    };
  }

  /** Background command status/cancel (#196), mirroring task_status shape. */
  private async commandStatusTool(call: ToolCall): Promise<ToolResult> {
    const commandId = this.stringArg(call, ['commandId']);
    const cancel = call.args?.cancel === true;
    if (!commandId) {
      return {
        id: call.id,
        tool: call.tool,
        output: JSON.stringify({
          commands: [...this.backgroundCommands.values()].map((e) => this.serializeBackgroundCommand(e)),
        }),
      };
    }
    const entry = this.backgroundCommands.get(commandId);
    if (!entry) {
      return {
        id: call.id,
        tool: call.tool,
        output: JSON.stringify({
          success: false,
          commandId,
          status: 'unknown',
          error: `Unknown background command "${commandId}"`,
        }),
      };
    }
    if (cancel && entry.status === 'running') {
      entry.cancelRequested = true;
      entry.spawned.proc.kill();
    }
    return { id: call.id, tool: call.tool, output: JSON.stringify(this.serializeBackgroundCommand(entry)) };
  }

  private async runCommand(call: ToolCall): Promise<ToolResult> {
    const cmd = this.stringArg(call, ['command', 'cmd']);
    if (!cmd) {
      return this.missingArg(call, 'command string', '{"command":"npm run build"}');
    }
    const parts = cmd.split(/\s+/);
    const first = parts[0];
    if (!isAllowedBinary(first)) {
      return { id: call.id, tool: call.tool, output: '', error: `Command "${first}" is not allowed` };
    }
    for (const re of BLOCKED_PATTERNS) {
      if (re.test(cmd)) {
        return { id: call.id, tool: call.tool, output: '', error: 'Command matches blocked pattern' };
      }
    }
    const timeout = clampCommandTimeout(call.args.timeout);

    if (this.dryRun) {
      return { id: call.id, tool: call.tool, output: `[DRY RUN] Would run: ${cmd} (timeout: ${timeout}ms)` };
    }

    if (this.askMode || this.readOnly) {
      const approved = await this.approvalPort.request(
        {
          id: call.id,
          tool: 'run_command',
          permission: 'execute',
          risk: cmd.startsWith('rm ') || cmd.startsWith('sudo ') ? 'high' : 'medium',
          command: cmd,
          description: cmd.slice(0, 120),
          details: `Directory: ${this.projectRoot}\nTimeout: ${timeout}ms`,
        },
        this.abortSignal,
      );
      if (!approved) {
        return {
          id: call.id,
          tool: call.tool,
          output: '',
          error:
            this.readOnly && !this.askMode
              ? 'Command rejected in plan (read-only) mode'
              : 'Command rejected by user (--ask mode)',
        };
      }
    }

    const isWin = process.platform === 'win32';
    const winCmdWrappers = new Set([
      'npm',
      'npx',
      'pnpm',
      'yarn',
      'next',
      'vite',
      'tsc',
      'eslint',
      'prettier',
      'gh',
      'code',
      'docker',
      'docker-compose',
    ]);
    let needsShell = isWin && winCmdWrappers.has(first);
    let spawnBin = needsShell ? `${first}.cmd` : first;
    let args = parts.slice(1);

    // workdir (#196): project-relative only — escapes are refused, never clamped.
    const workdirArg = typeof call.args.workdir === 'string' ? call.args.workdir : '';
    let cwd = this.projectRoot;
    if (workdirArg) {
      const resolved = path.resolve(this.projectRoot, workdirArg);
      if (resolved !== this.projectRoot && !resolved.startsWith(this.projectRoot + path.sep)) {
        return { id: call.id, tool: call.tool, output: '', error: 'workdir must be inside the project root' };
      }
      cwd = resolved;
    }

    // OS sandbox (pillar 4): network off, writes confined to the project root.
    // Opt-in via CODETHON_SANDBOX=seatbelt|bwrap; off/unsupported = passthrough.
    const sandboxed = applySandbox(resolveSandboxMode(process.env, process.platform), spawnBin, args, cwd);
    if (sandboxed.bin !== spawnBin) {
      spawnBin = sandboxed.bin;
      args = sandboxed.args;
      needsShell = false;
    }

    // Background (#196): return a handle immediately; poll/cancel via command_status.
    // No timeout unless the caller explicitly supplied one.
    if (call.args.background === true) {
      const entry = this.launchBackgroundCommand(cmd, spawnBin, args, {
        cwd,
        shell: needsShell,
        timeout: typeof call.args.timeout === 'number' ? timeout : undefined,
      });
      return {
        id: call.id,
        tool: call.tool,
        output: JSON.stringify({ background: true, commandId: entry.commandId, status: 'running', command: cmd }),
      };
    }

    try {
      const result = await this.runProcess(spawnBin, args, {
        cwd,
        timeout,
        shell: needsShell,
      });

      if (result.error) {
        // Check if this is a transient error worth retrying
        const errMsg = result.error.message;
        const isTransient =
          errMsg.includes('ETIMEDOUT') || errMsg.includes('ECONNREFUSED') || errMsg.includes('EAGAIN');
        if (!isTransient) {
          return {
            id: call.id,
            tool: call.tool,
            output: result.stderr?.trim() || '',
            error: this.buildCommandError(cmd, result.code ?? 1, result.stderr?.trim() || ''),
          };
        }
        // Fall through to retry logic for transient errors
      }

      if (result.code !== 0) {
        const stderr = result.stderr?.trim() || result.stdout?.trim() || '';
        return {
          id: call.id,
          tool: call.tool,
          output: stderr,
          error: this.buildCommandError(cmd, result.code ?? 1, stderr),
        };
      }

      return { id: call.id, tool: call.tool, output: result.stdout?.trim() || '(no output)' };
    } catch (e: any) {
      const errMsg = e.message || '';
      const isTransient = errMsg.includes('ETIMEDOUT') || errMsg.includes('ECONNREFUSED') || errMsg.includes('EAGAIN');
      if (!isTransient) {
        return {
          id: call.id,
          tool: call.tool,
          output: e.message,
          error: this.buildCommandError(cmd, e.status || 1, e.message),
        };
      }
      // Fall through to retry logic for transient errors
    }

    // Retry up to 2 more times for transient errors
    for (let retry = 0; retry < 2; retry++) {
      await new Promise((resolve) => setTimeout(resolve, 500 * (retry + 1)));

      try {
        const result = await this.runProcess(spawnBin, args, {
          cwd,
          timeout,
          shell: needsShell,
        });

        if (result.error) {
          const errMsg = result.error.message;
          const isStillTransient =
            errMsg.includes('ETIMEDOUT') || errMsg.includes('ECONNREFUSED') || errMsg.includes('EAGAIN');
          if (!isStillTransient) {
            return {
              id: call.id,
              tool: call.tool,
              output: result.stderr?.trim() || '',
              error: this.buildCommandError(cmd, result.code || 1, result.stderr?.trim() || ''),
            };
          }
          continue; // Retry again
        }

        if (result.code !== 0) {
          const stderr = result.stderr?.trim() || result.stdout?.trim() || '';
          return {
            id: call.id,
            tool: call.tool,
            output: stderr,
            error: this.buildCommandError(cmd, result.code ?? 1, stderr),
          };
        }

        return { id: call.id, tool: call.tool, output: result.stdout?.trim() || '(no output)' };
      } catch (e: any) {
        const errMsg = e.message || '';
        const isStillTransient =
          errMsg.includes('ETIMEDOUT') || errMsg.includes('ECONNREFUSED') || errMsg.includes('EAGAIN');
        if (!isStillTransient || retry >= 1) {
          return {
            id: call.id,
            tool: call.tool,
            output: e.message,
            error: this.buildCommandError(cmd, e.status || 1, e.message),
          };
        }
        // Retry again
      }
    }

    // If we get here, all retries failed with transient errors
    return { id: call.id, tool: call.tool, output: '', error: `Command failed after retries: ${cmd}` };
  }

  /**
   * Build a helpful error message when a command fails.
   * Provides context about what went wrong and suggestions for fixing it.
   */
  private buildCommandError(cmd: string, code: number, stderr: string): string {
    const stderrLines = stderr.split('\n').filter(Boolean).slice(0, 5);
    const stderrStr = stderrLines.length > 0 ? `\nstderr: ${stderrLines.join('\n')}` : '';
    const first = cmd.split(/\s+/)[0];

    // Common error patterns with actionable suggestions
    if (code === 127) {
      return `Command not found: "${cmd}". The command "${first}" may not be installed or not in PATH. Try running "which ${first}" to check if it's available.${stderrStr}`;
    }
    if (code === 126) {
      return `Permission denied: "${cmd}". The command exists but is not executable. Check file permissions with "ls -la".${stderrStr}`;
    }
    if (stderr.includes('ENOENT')) {
      return `File not found error. A file or directory referenced in the command doesn't exist.${stderrStr}\nSuggestion: Verify the file path exists and is spelled correctly.`;
    }
    if (stderr.includes('EACCES')) {
      return `Permission denied. You don't have permission to access a file or directory.${stderrStr}\nSuggestion: Check file permissions with "ls -la" and ensure you have write access.`;
    }
    if (stderr.includes('Cannot find module') || stderr.includes('module not found')) {
      return `Module not found. A required npm package is missing.${stderrStr}\nSuggestion: Run "npm install" to install missing dependencies.`;
    }
    if (stderr.includes('SyntaxError') || stderr.includes('ParseError') || stderr.includes('Unexpected token')) {
      return `Syntax error in the code.${stderrStr}\nSuggestion: Check for syntax errors like missing brackets, semicolons, quotes, or parentheses.`;
    }
    if (stderr.includes('TS')) {
      return `TypeScript compilation error.${stderrStr}\nSuggestion: Fix the TypeScript type errors before running again.`;
    }

    return `Command failed with exit code ${code}.${stderrStr}`;
  }

  async undoLastWrite(): Promise<string[]> {
    const undone: string[] = [];
    for (const [filePath, content] of this.fileHistory) {
      if (content !== undefined) {
        fs.writeFileSync(filePath, content, 'utf-8');
        undone.push(filePath);
      }
    }
    this.fileHistory.clear();
    return undone;
  }
}

export function formatToolCallForPrompt(): string {
  return TOOL_DEFINITIONS.map((t) => {
    const params = Object.entries(t.parameters)
      .map(([k, v]: [string, any]) => `  ${k}: ${v.description}${v.type === 'number' ? ' (number)' : ''}`)
      .join('\n');
    return `## ${t.name}\n${t.description}\nParameters:\n${params}`;
  }).join('\n\n');
}

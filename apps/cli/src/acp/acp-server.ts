import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { JobLoop as JobLoopType } from '../cil/job-loop';
import { buildStructuredCompactionSummary, JobLoop, type SubagentEvent } from '../cil/job-loop';
import { getToolLabel, getToolRegistration } from '../cil/tools';
import { canonicalProjectKey, getLLMConfig } from '../utils/config';
import { SessionStore, type LoadedSession } from '../sessions/session-store';
import {
  listModels,
  resolveModelInfo,
  getModelInfo,
  modelSupportsImages,
  splitModelVariant,
  validateModelVariant,
} from '../llm/model-registry';
import {
  MAX_IMAGE_BYTES,
  MAX_IMAGES_PER_TURN,
  MAX_TOTAL_IMAGE_BYTES,
  base64DecodedBytes,
  imageDegradationNote,
  type MessageImagePart,
} from '../llm/providers/index';
import { loadMcpServers, type McpServerConfig } from '../mcp/mcp-config';
import { performRedo, performUndo } from '../sessions/git-shadow-snapshots';
import { ApprovalRuleStore, PolicyApprovalPort } from '../utils/approval-rules';
import type { ApprovalPort, ApprovalPortRequest } from '../utils/approval-port';
import { truncateText } from '../ui/terminal-text';
import { CODETHON_VERSION } from '../utils/version';
import { maybeGenerateSessionTitle } from '../sessions/auto-title';
import { discoverUserCommands, resolveUserCommandInvocation } from '../commands/markdown-commands';
import { discoverSkills, resolveSkillInvocation } from '../skills/skills';
import { discoverAgentPresets, parseAgentMention, parseModelRef } from '../agents/agent-presets';

/**
 * ACP (Agent Client Protocol) agent over stdio (#128): NDJSON
 * JSON-RPC 2.0 on stdin/stdout. Stdout carries protocol messages
 * ONLY — all diagnostics go to stderr (the same clean-stream
 * discipline as `--print`). Sessions map onto the session store
 * (load/resume/fork/list/close/delete), prompts run the canonical
 * JobLoop with continuity via stored checkpoints, permissions route
 * through `session/request_permission` (once/always/reject) wrapped
 * by the saved-rules policy port, and client-supplied stdio MCP
 * servers merge over user config for the session's prompts.
 */

type JsonRpcId = number | string;

interface AcpSession {
  sessionId: string;
  cwd: string;
  store: SessionStore;
  modelOverride?: { provider: string; modelId: string };
  mcpServers: McpServerConfig[];
  activeLoop?: JobLoopType;
  cancelRequested: boolean;
}

interface PendingPermission {
  sessionId: string;
  resolve: (optionId: string | null) => void;
}

const PERMISSION_OPTIONS = [
  { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
  { optionId: 'always', kind: 'allow_always', name: 'Always allow' },
  { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
];

function kindForPermission(permission?: string): string {
  switch (permission) {
    case 'read':
      return 'read';
    case 'write':
      return 'edit';
    case 'execute':
      return 'execute';
    case 'network':
      return 'fetch';
    default:
      return 'other';
  }
}

function isRecord(v: unknown): v is Record<string, any> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

function sumUsage(loaded: LoadedSession): {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  estimated: boolean;
} {
  const totals = { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, estimated: false };
  for (const rec of loaded.records) {
    if (rec.type !== 'usage') continue;
    totals.promptTokens += typeof rec.data.promptTokens === 'number' ? rec.data.promptTokens : 0;
    totals.completionTokens += typeof rec.data.completionTokens === 'number' ? rec.data.completionTokens : 0;
    totals.totalTokens += typeof rec.data.totalTokens === 'number' ? rec.data.totalTokens : 0;
    totals.costUsd += typeof rec.data.costUsd === 'number' ? rec.data.costUsd : 0;
    if (rec.data.estimated === true) totals.estimated = true;
  }
  return totals;
}

export interface AcpServerOptions {
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  processCwd?: string;
  log?: (msg: string) => void;
}

export class AcpServer {
  private readonly sessions = new Map<string, AcpSession>();
  private readonly stores = new Map<string, SessionStore>();
  private readonly pendingPermissions = new Map<string, PendingPermission>();
  private permCounter = 0;
  private buffer = '';
  private readonly log: (msg: string) => void;

  constructor(private readonly opts: AcpServerOptions) {
    this.log = opts.log ?? (() => {});
  }

  run(): Promise<void> {
    const input = this.opts.input as AsyncIterable<string | Buffer>;
    return (async () => {
      for await (const chunk of input) {
        this.buffer += chunk.toString();
        let idx = this.buffer.indexOf('\n');
        while (idx >= 0) {
          const line = this.buffer.slice(0, idx).trim();
          this.buffer = this.buffer.slice(idx + 1);
          if (line) void this.handleLine(line);
          idx = this.buffer.indexOf('\n');
        }
      }
      // Settle anything outstanding so prompt promises never hang.
      for (const [, pending] of this.pendingPermissions) pending.resolve(null);
      this.pendingPermissions.clear();
    })();
  }

  // ── wire helpers ──────────────────────────────────────────────────

  private send(payload: Record<string, unknown>): void {
    this.opts.output.write(`${JSON.stringify(payload)}\n`);
  }

  private respond(id: JsonRpcId | undefined, result: unknown): void {
    if (id === undefined) return;
    this.send({ jsonrpc: '2.0', id, result });
  }

  private respondError(id: JsonRpcId | undefined, code: number, message: string, data?: unknown): void {
    if (id === undefined) return;
    this.send({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  private sessionUpdate(sessionId: string, update: Record<string, unknown>): void {
    this.notify('session/update', { sessionId, update });
  }

  // ── dispatch ──────────────────────────────────────────────────────

  private async handleLine(line: string): Promise<void> {
    let msg: Record<string, any>;
    try {
      msg = JSON.parse(line) as Record<string, any>;
    } catch {
      this.log(`ignoring non-JSON input line: ${line.slice(0, 80)}`);
      return;
    }
    // Response to one of our permission requests?
    if (typeof msg.method !== 'string' && (typeof msg.id === 'string' || typeof msg.id === 'number')) {
      const key = String(msg.id);
      const pending = this.pendingPermissions.get(key);
      if (pending) {
        this.pendingPermissions.delete(key);
        const outcome = isRecord(msg.result) && isRecord(msg.result.outcome) ? msg.result.outcome : null;
        const optionId = typeof outcome?.optionId === 'string' ? outcome.optionId : null;
        pending.resolve(outcome?.outcome === 'selected' ? optionId : null);
      }
      return;
    }
    if (typeof msg.method !== 'string') {
      this.log('ignoring message without method');
      return;
    }
    const id = typeof msg.id === 'number' || typeof msg.id === 'string' ? (msg.id as JsonRpcId) : undefined;
    const params = isRecord(msg.params) ? msg.params : {};
    try {
      switch (msg.method) {
        case 'initialize':
          this.respond(id, this.handleInitialize(params));
          break;
        case 'authenticate':
          this.handleAuthenticate(id, params);
          break;
        case 'session/new': {
          const result = this.handleSessionNew(params);
          this.respond(id, result);
          this.sendAvailableCommands(result.sessionId as string);
          break;
        }
        case 'session/load': {
          const result = this.handleSessionLoad(params, true);
          this.respond(id, result);
          this.sendAvailableCommands(result.sessionId as string);
          break;
        }
        case 'session/resume': {
          const result = this.handleSessionLoad(params, false);
          this.respond(id, result);
          this.sendAvailableCommands(result.sessionId as string);
          break;
        }
        case 'session/fork':
          this.respond(id, this.handleSessionFork(params));
          break;
        case 'session/list':
          this.respond(id, this.handleSessionList(params));
          break;
        case 'session/close':
          this.respond(id, this.handleSessionClose(params));
          break;
        case 'session/delete':
          this.respond(id, this.handleSessionDelete(params));
          break;
        case 'session/set_config_option':
          this.respond(id, this.handleSetConfigOption(id, params));
          break;
        case 'session/prompt':
          void this.handlePrompt(id, params);
          break;
        case 'session/cancel':
          this.respond(id, this.handleSessionCancel(params));
          break;
        case '$/cancel_request':
          this.handleCancelRequest(params);
          break;
        default:
          if (id !== undefined) {
            this.respondError(id, -32601, `Method not found: ${msg.method}`);
          }
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = (err as { rpcCode?: number }).rpcCode ?? -32603;
      this.log(`error handling ${msg.method}: ${message}`);
      if (id !== undefined) this.respondError(id, code, message);
    }
  }

  private handleInitialize(params: Record<string, any>): Record<string, unknown> {
    void params;
    return {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          embeddedContext: true,
          // Advertised only when the configured model actually accepts
          // images (#168); per-prompt degradation notes cover switches.
          image: modelSupportsImages(getLLMConfig().provider as never, getLLMConfig().model ?? ''),
        },
        mcpCapabilities: { stdio: true, http: false },
        sessionCapabilities: {
          list: {},
          resume: {},
          fork: {},
          close: {},
          delete: {},
          additionalDirectories: {},
        },
      },
      authMethods: [
        {
          id: 'codethon-login',
          name: 'Login with CodeThon',
          description: 'Run `ct auth add` in a terminal to configure a provider, then reconnect.',
        },
      ],
      serverInfo: { name: 'codethon-cli', version: CODETHON_VERSION },
    };
  }

  private handleAuthenticate(id: JsonRpcId | undefined, params: Record<string, any>): void {
    if (params.methodId === 'codethon-login') {
      this.respond(id, {});
      return;
    }
    this.respondError(id, -32000, 'Authentication required', { errorName: 'auth_required' });
  }

  // ── session helpers ───────────────────────────────────────────────

  private storeForCwd(cwd: string): SessionStore {
    const key = canonicalProjectKey(cwd);
    let store = this.stores.get(key);
    if (!store) {
      store = new SessionStore(key);
      this.stores.set(key, store);
    }
    return store;
  }

  private requireAbsoluteCwd(raw: unknown): string {
    if (typeof raw !== 'string' || !path.isAbsolute(raw)) {
      throw Object.assign(new Error('cwd must be an absolute path'), { rpcCode: -32602 });
    }
    return raw;
  }

  private mergeClientMcpServers(raw: unknown): McpServerConfig[] {
    const byName = new Map<string, McpServerConfig>();
    for (const s of loadMcpServers()) byName.set(s.name, s);
    if (Array.isArray(raw)) {
      for (const entry of raw) {
        if (!isRecord(entry) || entry.type !== 'stdio') continue; // http/SSE client servers: unsupported (documented)
        if (typeof entry.name !== 'string' || typeof entry.command !== 'string' || !entry.name || !entry.command)
          continue;
        byName.set(entry.name, {
          name: entry.name,
          command: entry.command,
          args: Array.isArray(entry.args) ? entry.args.filter((a: any) => typeof a === 'string') : [],
          env: isRecord(entry.env)
            ? Object.fromEntries(Object.entries(entry.env).filter(([, v]) => typeof v === 'string'))
            : {},
          permission: 'ask',
        });
      }
    }
    return [...byName.values()];
  }

  private configOptionsFor(session?: AcpSession): Array<Record<string, unknown>> {
    const config = getLLMConfig();
    const current = session?.modelOverride
      ? `${session.modelOverride.provider}/${session.modelOverride.modelId}`
      : `${config.provider}/${config.model || ''}${config.variant ? `#${config.variant}` : ''}`;
    const options = listModels().flatMap((m) => [
      {
        value: `${m.provider}/${m.modelId}`,
        name: m.source === 'catalog' ? `${m.displayName} (catalog)` : m.displayName,
      },
      ...(m.variants ?? []).map((v) => ({
        value: `${m.provider}/${m.modelId}#${v}`,
        name: `${m.displayName} (${v})`,
      })),
    ]);
    return [
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: current,
        options,
      },
    ];
  }

  private sendAvailableCommands(sessionId: unknown): void {
    if (typeof sessionId !== 'string') return;
    const session = this.sessions.get(sessionId);
    const userCommands = session
      ? [...discoverUserCommands({ cwd: session.cwd }).values()].map((c) => ({
          name: c.name,
          description: c.description || `User command /${c.name}`,
        }))
      : [];
    const skills = session
      ? [...discoverSkills({ cwd: session.cwd }).values()].map((s) => ({
          name: s.name,
          description: s.description || `Skill ${s.name}`,
        }))
      : [];
    this.sessionUpdate(sessionId, {
      sessionUpdate: 'available_commands_update',
      availableCommands: [
        { name: 'compact', description: 'Compact the session' },
        { name: 'undo', description: 'Undo the last snapshot-attributed agent iteration' },
        { name: 'redo', description: 'Redo the last undone iteration' },
        ...userCommands,
        ...skills,
      ],
    });
  }

  private attachSession(sessionId: string, cwd: string, mcpRaw?: unknown): AcpSession {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const store = this.storeForCwd(cwd);
    const loaded = store.loadSession(sessionId);
    if (!loaded) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { rpcCode: -32602 });
    }
    const session: AcpSession = {
      sessionId,
      cwd,
      store,
      mcpServers: this.mergeClientMcpServers(mcpRaw),
      cancelRequested: false,
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  private findSession(sessionId: unknown, cwdRaw?: unknown): AcpSession {
    if (typeof sessionId !== 'string' || !sessionId) {
      throw Object.assign(new Error('sessionId is required'), { rpcCode: -32602 });
    }
    const known = this.sessions.get(sessionId);
    if (known) return known;
    const cwd = cwdRaw !== undefined ? this.requireAbsoluteCwd(cwdRaw) : (this.opts.processCwd ?? process.cwd());
    return this.attachSession(sessionId, cwd);
  }

  // ── session methods ───────────────────────────────────────────────

  private handleSessionNew(params: Record<string, any>): Record<string, unknown> {
    const cwd = this.requireAbsoluteCwd(params.cwd);
    const store = this.storeForCwd(cwd);
    const meta = store.createSession({ kind: 'acp', title: path.basename(cwd) });
    const session: AcpSession = {
      sessionId: meta.sessionId,
      cwd,
      store,
      mcpServers: this.mergeClientMcpServers(params.mcpServers),
      cancelRequested: false,
    };
    this.sessions.set(meta.sessionId, session);
    return { sessionId: meta.sessionId, configOptions: this.configOptionsFor(session) };
  }

  private handleSessionLoad(params: Record<string, any>, replay: boolean): Record<string, unknown> {
    const session = this.findSession(params.sessionId, params.cwd);
    if (replay) {
      const loaded = session.store.loadSession(session.sessionId);
      if (loaded) {
        for (const rec of loaded.records) {
          if (rec.type !== 'message') continue;
          const role = typeof rec.data.role === 'string' ? rec.data.role : 'user';
          const text = typeof rec.data.content === 'string' ? rec.data.content : '';
          if (!text) continue;
          this.sessionUpdate(session.sessionId, {
            sessionUpdate: role === 'assistant' ? 'agent_message_chunk' : 'user_message_chunk',
            content: { type: 'text', text },
          });
        }
      }
    }
    return { sessionId: session.sessionId, configOptions: this.configOptionsFor(session) };
  }

  private handleSessionFork(params: Record<string, any>): Record<string, unknown> {
    const source = this.findSession(params.sessionId, params.cwd);
    const uptoSeq =
      typeof params.messageId === 'string' && /^\d+$/.test(params.messageId)
        ? Number.parseInt(params.messageId, 10)
        : undefined;
    const meta = source.store.forkSession(source.sessionId, uptoSeq !== undefined ? { uptoSeq } : {});
    const fork: AcpSession = {
      sessionId: meta.sessionId,
      cwd: source.cwd,
      store: source.store,
      mcpServers: source.mcpServers,
      modelOverride: source.modelOverride ? { ...source.modelOverride } : undefined,
      cancelRequested: false,
    };
    this.sessions.set(meta.sessionId, fork);
    return { sessionId: meta.sessionId, configOptions: this.configOptionsFor(fork) };
  }

  private handleSessionList(params: Record<string, any>): Record<string, unknown> {
    const cwd =
      params.cwd !== undefined ? this.requireAbsoluteCwd(params.cwd) : (this.opts.processCwd ?? process.cwd());
    const store = this.storeForCwd(cwd);
    const limit = typeof params.limit === 'number' && params.limit > 0 ? Math.min(Math.floor(params.limit), 500) : 100;
    const offset =
      typeof params.cursor === 'string' && /^\d+$/.test(params.cursor) ? Number.parseInt(params.cursor, 10) : 0;
    const all = store.listSessions();
    const page = all.slice(offset, offset + limit);
    const result: Record<string, unknown> = {
      sessions: page.map((m) => ({
        sessionId: m.sessionId,
        cwd: this.sessions.get(m.sessionId)?.cwd ?? m.projectKey,
        title: m.title ?? undefined,
        updatedAt: m.updatedAt,
      })),
    };
    if (offset + limit < all.length) result.nextCursor = String(offset + limit);
    return result;
  }

  private handleSessionClose(params: Record<string, any>): Record<string, unknown> {
    const session = this.findSession(params.sessionId, params.cwd);
    session.cancelRequested = true;
    session.activeLoop?.cancel('Session closed by client.');
    this.sessions.delete(session.sessionId);
    return {};
  }

  private handleSessionDelete(params: Record<string, any>): Record<string, unknown> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    if (!sessionId) throw Object.assign(new Error('sessionId is required'), { rpcCode: -32602 });
    const cwd =
      params.cwd !== undefined ? this.requireAbsoluteCwd(params.cwd) : (this.opts.processCwd ?? process.cwd());
    const known = this.sessions.get(sessionId);
    known?.activeLoop?.cancel('Session deleted by client.');
    this.sessions.delete(sessionId);
    const store = known?.store ?? this.storeForCwd(cwd);
    for (const suffix of ['.meta.json', '.events.jsonl', '.lock']) {
      try {
        fs.rmSync(path.join(store.projectDir, `${sessionId}${suffix}`), { force: true });
      } catch {
        /* already gone */
      }
    }
    return {};
  }

  private handleSetConfigOption(id: JsonRpcId | undefined, params: Record<string, any>): Record<string, unknown> {
    const session = this.findSession(params.sessionId, params.cwd);
    if (params.configId !== 'model' || typeof params.value !== 'string') {
      throw Object.assign(new Error('only configId "model" with a string value is supported'), { rpcCode: -32602 });
    }
    const slash = params.value.indexOf('/');
    const provider = slash > 0 ? params.value.slice(0, slash) : '';
    const rawModel = slash > 0 ? params.value.slice(slash + 1) : '';
    const { modelId, variant } = splitModelVariant(rawModel);
    if (!provider || !modelId || !getModelInfo(provider as never, modelId)) {
      throw Object.assign(new Error(`Unknown model: ${params.value}`), { rpcCode: -32602 });
    }
    const variantError = validateModelVariant(provider as never, modelId, variant);
    if (variantError) {
      throw Object.assign(new Error(variantError), { rpcCode: -32602 });
    }
    // Keep the #variant suffix in the override modelId: the provider
    // splits and applies it (#165); configOptions echo it back verbatim.
    session.modelOverride = { provider, modelId: variant ? `${modelId}#${variant}` : modelId };
    void id;
    return { configOptions: this.configOptionsFor(session) };
  }

  private handleSessionCancel(params: Record<string, any>): Record<string, unknown> {
    const sessionId = typeof params.sessionId === 'string' ? params.sessionId : '';
    const session = this.sessions.get(sessionId);
    if (session) {
      session.cancelRequested = true;
      session.activeLoop?.cancel('Cancelled by client.');
    }
    return {};
  }

  private handleCancelRequest(params: Record<string, any>): void {
    if (typeof params.requestId === 'string') {
      const key = params.requestId;
      const pending = this.pendingPermissions.get(key);
      if (pending) {
        this.pendingPermissions.delete(key);
        pending.resolve(null);
        return;
      }
    }
    if (typeof params.sessionId === 'string') {
      const session = this.sessions.get(params.sessionId);
      if (session) {
        session.cancelRequested = true;
        session.activeLoop?.cancel('Cancelled by client.');
      }
    }
  }

  // ── permissions ───────────────────────────────────────────────────

  private requestPermission(
    session: AcpSession,
    req: ApprovalPortRequest,
    signal?: AbortSignal,
  ): Promise<string | null> {
    const permId = `perm-${++this.permCounter}`;
    return new Promise((resolve) => {
      let settled = false;
      const settle = (optionId: string | null) => {
        if (settled) return;
        settled = true;
        this.pendingPermissions.delete(permId);
        signal?.removeEventListener('abort', onAbort);
        resolve(optionId);
      };
      const onAbort = () => settle(null);
      if (signal?.aborted) {
        settle(null);
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pendingPermissions.set(permId, { sessionId: session.sessionId, resolve: settle });
      this.send({
        jsonrpc: '2.0',
        id: permId,
        method: 'session/request_permission',
        params: {
          sessionId: session.sessionId,
          toolCall: {
            toolCallId: req.id,
            title: req.description,
            kind: kindForPermission(req.permission),
            status: 'pending',
            ...(req.targetPath ? { locations: [{ path: req.targetPath }] } : {}),
            ...(req.diff || req.diffSummary
              ? {
                  content: [
                    ...(req.diff
                      ? [
                          {
                            type: 'diff',
                            path: req.diff.path,
                            ...(req.diff.oldText !== undefined ? { oldText: req.diff.oldText } : {}),
                            ...(req.diff.newText !== undefined ? { newText: req.diff.newText } : {}),
                          },
                        ]
                      : []),
                    ...(req.diffSummary ? [{ type: 'content', content: { type: 'text', text: req.diffSummary } }] : []),
                  ],
                }
              : {}),
          },
          options: PERMISSION_OPTIONS,
        },
      });
    });
  }

  private approvalPortFor(session: AcpSession): ApprovalPort {
    const ruleStore = new ApprovalRuleStore({ projectKey: canonicalProjectKey(session.cwd) });
    const acpPort: ApprovalPort = {
      request: async (req, signal) => {
        const optionId = await this.requestPermission(session, req, signal);
        if (optionId === 'always') {
          try {
            ruleStore.rememberApproval(req);
          } catch {
            /* persistence best-effort */
          }
          return true;
        }
        return optionId === 'once';
      },
    };
    return new PolicyApprovalPort(acpPort, ruleStore);
  }

  // ── prompt handling ───────────────────────────────────────────────

  private extractPromptText(blocks: unknown): string {
    if (!Array.isArray(blocks)) return '';
    const parts: string[] = [];
    for (const block of blocks) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      } else if (block.type === 'resource') {
        const text = isRecord(block.resource) && typeof block.resource.text === 'string' ? block.resource.text : null;
        if (text) parts.push(text);
      } else if (block.type === 'resource_link' && typeof block.uri === 'string') {
        parts.push(this.resourceLinkText(block.uri));
      }
      // Image blocks are handled by extractPromptImages (#168), not as
      // text; audio blocks are ignored by design.
    }
    return parts.join('\n');
  }

  /**
   * Image-block extraction (#168): validates base64 data and data-URI
   * forms, enforces per-image/total/count caps (oversize is a clear
   * prompt rejection, never truncation), passes http(s) URIs through
   * as remote parts, and turns every other shape into an explicit
   * omission note. Support gating by model happens in handlePrompt.
   */
  private extractPromptImages(blocks: unknown): {
    parts: MessageImagePart[];
    notes: string[];
    error?: string;
  } {
    const parts: MessageImagePart[] = [];
    const notes: string[] = [];
    if (!Array.isArray(blocks)) return { parts, notes };
    let imageBlocks = 0;
    let totalBytes = 0;
    for (const block of blocks) {
      if (!isRecord(block) || block.type !== 'image') continue;
      imageBlocks++;
      if (imageBlocks > MAX_IMAGES_PER_TURN) {
        return { parts, notes, error: `too many images in one prompt (max ${MAX_IMAGES_PER_TURN} per turn)` };
      }
      const parsed = this.parseImageBlock(block);
      if (parsed.note) notes.push(parsed.note);
      if (parsed.part) {
        if (parsed.part.data) {
          const bytes = base64DecodedBytes(parsed.part.data);
          if (bytes > MAX_IMAGE_BYTES) {
            return {
              parts,
              notes,
              error: `image exceeds the ${MAX_IMAGE_BYTES} byte per-image limit (${bytes} bytes decoded)`,
            };
          }
          totalBytes += bytes;
          if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
            return {
              parts,
              notes,
              error: `images exceed the ${MAX_TOTAL_IMAGE_BYTES} byte total limit for one prompt`,
            };
          }
        }
        parts.push(parsed.part);
      }
    }
    return { parts, notes };
  }

  private parseImageBlock(block: Record<string, any>): { part?: MessageImagePart; note?: string } {
    const mimeRaw = typeof block.mimeType === 'string' ? block.mimeType.trim().toLowerCase() : undefined;
    const validMime = (mime: string | undefined): boolean => mime === undefined || mime.startsWith('image/');

    if (typeof block.data === 'string' && block.data.trim()) {
      if (!validMime(mimeRaw)) {
        return {
          note: imageDegradationNote([{ mediaType: mimeRaw }], `invalid mimeType "${mimeRaw}"`),
        };
      }
      const cleaned = block.data.replace(/\s/g, '');
      if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
        return { note: imageDegradationNote([{ mediaType: mimeRaw }], 'malformed base64 image data') };
      }
      return { part: { mediaType: mimeRaw ?? 'image/png', data: cleaned } };
    }

    if (typeof block.uri === 'string' && block.uri.trim()) {
      const uri = block.uri.trim();
      const dataUri = /^data:([^;,]*)(;base64)?,([\s\S]*)$/i.exec(uri);
      if (dataUri) {
        const mime = dataUri[1] ? dataUri[1].toLowerCase() : mimeRaw;
        if (!dataUri[2]) {
          return { note: imageDegradationNote([{ url: uri }], 'non-base64 data URI images are not supported') };
        }
        if (!validMime(mime)) {
          return { note: imageDegradationNote([{ url: uri }], 'data URI is not an image') };
        }
        const cleaned = dataUri[3].replace(/\s/g, '');
        if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
          return { note: imageDegradationNote([{ url: uri }], 'malformed base64 image data') };
        }
        return { part: { mediaType: mime ?? 'image/png', data: cleaned } };
      }
      if (/^https?:\/\//i.test(uri)) {
        if (!validMime(mimeRaw)) {
          return { note: imageDegradationNote([{ url: uri }], `invalid mimeType "${mimeRaw}"`) };
        }
        return { part: { url: uri, ...(mimeRaw ? { mediaType: mimeRaw } : {}) } };
      }
      return {
        note: imageDegradationNote([{ url: uri }], 'unsupported image URI scheme (send base64 data or an http(s) URL)'),
      };
    }

    return { note: imageDegradationNote([{}], 'malformed image block (no data or uri)') };
  }

  private resourceLinkText(uri: string): string {
    if (uri.startsWith('file:')) {
      try {
        const filePath = fileURLToPath(uri);
        const content = fs.readFileSync(filePath, 'utf-8');
        return truncateText(content, 20_000);
      } catch {
        return `[linked file unavailable: ${uri}]`;
      }
    }
    return `[link: ${uri}]`;
  }

  private forwardSubagent(session: AcpSession, event: SubagentEvent): void {
    const toolCallId = `${event.sessionId ?? 'subagent'}:task`;
    this.sessionUpdate(session.sessionId, {
      sessionUpdate: event.kind === 'started' ? 'tool_call' : 'tool_call_update',
      toolCallId,
      title: event.title || 'subagent',
      status: event.kind === 'started' ? 'pending' : event.success ? 'completed' : 'failed',
      _meta: {
        'codethon/child-session': {
          id: event.sessionId,
          parentID: session.sessionId,
          depth: 1,
          title: event.title,
        },
      },
    });
  }

  private handleCompact(session: AcpSession): void {
    const loaded = session.store.loadSession(session.sessionId);
    const messages = (loaded?.records ?? [])
      .filter((r) => r.type === 'message')
      .map((r) => ({
        role: (typeof r.data.role === 'string' ? r.data.role : 'user') as 'user' | 'assistant',
        content: typeof r.data.content === 'string' ? r.data.content : '',
        ...(Array.isArray(r.data.images) ? { images: r.data.images as MessageImagePart[] } : {}),
      }));
    if (messages.length <= 8) {
      this.sessionUpdate(session.sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'Nothing to compact yet.' },
      });
      return;
    }
    const old = messages.slice(0, -8);
    const keep = messages.slice(-8);
    const goalText = (messages.find((m) => m.role === 'user')?.content ?? '(acp session)').slice(0, 200);
    let snapshot = { artifacts: [], checks: [], errors: [] as string[], toolCount: 0 };
    const lastCheckpoint = [...(loaded?.records ?? [])].reverse().find((r) => r.type === 'checkpoint');
    if (isRecord(lastCheckpoint?.data.snapshot)) {
      snapshot = lastCheckpoint.data.snapshot as typeof snapshot;
    }
    const { text, data } = buildStructuredCompactionSummary({ goal: goalText, oldMessages: old, snapshot, todos: [] });
    session.store.appendRecord(session.sessionId, 'compaction', {
      at: new Date().toISOString(),
      goal: goalText,
      summary: text,
      ...data,
      droppedMessages: old.length,
    });
    session.store.appendRecord(session.sessionId, 'checkpoint', {
      source: 'jobloop',
      iteration: 0,
      goal: goalText,
      conversation: [{ role: 'assistant', content: text }, ...keep],
      projectContext: '',
      startTime: 0,
      timestamp: Date.now(),
      snapshot,
    });
    this.sessionUpdate(session.sessionId, {
      sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: `Compacted ${old.length} message(s).` },
    });
  }

  private async handlePrompt(id: JsonRpcId | undefined, params: Record<string, any>): Promise<void> {
    let session: AcpSession;
    try {
      session = this.findSession(params.sessionId, params.cwd);
    } catch (err) {
      const code = (err as { rpcCode?: number }).rpcCode ?? -32602;
      this.respondError(id, code, err instanceof Error ? err.message : String(err));
      return;
    }
    if (session.activeLoop) {
      this.respondError(id, -32602, `Session ${session.sessionId} already has an active prompt`);
      return;
    }
    const extractedImages = this.extractPromptImages(params.prompt);
    if (extractedImages.error) {
      this.respondError(id, -32602, extractedImages.error);
      return;
    }
    let promptText = this.extractPromptText(params.prompt);
    if (!promptText.trim() && extractedImages.parts.length === 0 && extractedImages.notes.length === 0) {
      this.respondError(id, -32602, 'prompt must contain at least one text/resource/image block');
      return;
    }

    // Built-in /undo + /redo (#162): staged snapshot rollback/replay
    // executed directly (client-initiated = user intent), like /compact.
    if (promptText.trim() === '/undo' || promptText.trim() === '/redo') {
      try {
        const outcome =
          promptText.trim() === '/undo'
            ? await performUndo(session.store, session.cwd)
            : await performRedo(session.store, session.cwd);
        this.sessionUpdate(session.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: outcome.message },
        });
        this.respond(id, { stopReason: 'end_turn' });
      } catch (err) {
        this.respondError(id, -32603, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    // Markdown user commands (#149): `/name args` expands before the
    // built-in /compact check (built-ins win name collisions).
    let promptModelOverride = session.modelOverride;
    const trimmedPrompt = promptText.trim();
    if (trimmedPrompt.startsWith('/')) {
      const spaceIdx = trimmedPrompt.indexOf(' ');
      const cmdName = spaceIdx >= 0 ? trimmedPrompt.slice(1, spaceIdx) : trimmedPrompt.slice(1);
      const cmdArgs = spaceIdx >= 0 ? trimmedPrompt.slice(spaceIdx + 1) : '';
      if (cmdName && cmdName !== 'compact') {
        const invocation = resolveUserCommandInvocation(cmdName, cmdArgs, { cwd: session.cwd });
        if (invocation?.kind === 'error') {
          this.sessionUpdate(session.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: invocation.message },
          });
          this.respond(id, { stopReason: 'end_turn' });
          return;
        }
        if (invocation) {
          if (invocation.kind === 'execute') {
            promptText = invocation.executionContext
              ? `${invocation.executionContext}\n\n---\n${invocation.text}`
              : invocation.text;
            if (invocation.modelOverride) {
              promptModelOverride = invocation.modelOverride;
            }
          } else {
            promptText = invocation.text;
          }
        } else {
          // Skills (#151): `/skill-name rest` prepends the skill body.
          const skillInvocation = resolveSkillInvocation(promptText, discoverSkills({ cwd: session.cwd }));
          if (skillInvocation) {
            promptText = skillInvocation.text;
          }
        }
      }
    }

    // @agent mentions (#160): preset context + per-prompt model override.
    if (promptText.trim().startsWith('@')) {
      const mention = parseAgentMention(promptText, discoverAgentPresets({ cwd: session.cwd }));
      if (mention && 'error' in mention) {
        this.sessionUpdate(session.sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: mention.error },
        });
        this.respond(id, { stopReason: 'end_turn' });
        return;
      }
      if (mention) {
        if (!mention.rest) {
          this.sessionUpdate(session.sessionId, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: `Usage: @${mention.preset.name} <prompt>` },
          });
          this.respond(id, { stopReason: 'end_turn' });
          return;
        }
        promptText = mention.preset.systemPrompt
          ? `${mention.preset.systemPrompt}\n\n---\n${mention.rest}`
          : mention.rest;
        const presetModel = mention.preset.model ? parseModelRef(mention.preset.model) : null;
        if (presetModel) promptModelOverride = presetModel;
      }
    }

    // Image support gating (#168) after slash/@agent model overrides
    // settle: unsupported models get an explicit omission note in the
    // prompt text; supported models carry real image parts into the
    // loop (and thereby into checkpoints/session records).
    let promptImages: MessageImagePart[] = [];
    {
      const llmForImages = getLLMConfig();
      const imageProvider = promptModelOverride?.provider ?? llmForImages.provider;
      const imageModel = promptModelOverride?.modelId ?? llmForImages.model ?? '';
      const imageNotes: string[] = [...extractedImages.notes];
      if (extractedImages.parts.length > 0) {
        if (modelSupportsImages(imageProvider as never, imageModel)) {
          promptImages = extractedImages.parts;
        } else {
          imageNotes.push(
            imageDegradationNote(
              extractedImages.parts,
              `model ${imageProvider}/${imageModel} does not support image input`,
            ),
          );
        }
      }
      if (!promptText.trim()) {
        promptText = promptImages.length > 0 ? 'Describe the attached image(s).' : imageNotes.join('\n');
      } else if (imageNotes.length > 0) {
        promptText = `${promptText}\n${imageNotes.join('\n')}`;
      }
    }

    if (promptText.trim() === '/compact') {
      try {
        this.handleCompact(session);
        this.respond(id, { stopReason: 'end_turn' });
      } catch (err) {
        this.respondError(id, -32603, err instanceof Error ? err.message : String(err));
      }
      return;
    }

    session.cancelRequested = false;
    const store = session.store;
    const sessionId = session.sessionId;
    try {
      store.appendRecord(sessionId, 'message', {
        role: 'user',
        content: promptText,
        ...(promptImages.length ? { images: promptImages } : {}),
      });
    } catch {
      /* best effort */
    }
    this.sessionUpdate(sessionId, {
      sessionUpdate: 'user_message_chunk',
      content: { type: 'text', text: promptText },
    });

    const resumeCheckpoint = JobLoop.loadStoredCheckpoint(store, sessionId);
    const resumeFrom = resumeCheckpoint
      ? {
          conversation: resumeCheckpoint.conversation,
          iteration: resumeCheckpoint.iteration,
          snapshot: resumeCheckpoint.snapshot,
          usage: (() => {
            const loaded = store.loadSession(sessionId);
            return loaded
              ? sumUsage(loaded)
              : { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, estimated: false };
          })(),
        }
      : undefined;

    const loop = new JobLoop(
      session.cwd,
      40,
      true,
      false,
      false,
      {},
      {
        approvalPort: this.approvalPortFor(session),
        mcpServers: session.mcpServers.length ? session.mcpServers : undefined,
        subagentSessionStore: store,
        onSubagentEvent: (event) => this.forwardSubagent(session, event),
        snapshots: true,
        modelOverride: promptModelOverride,
        onCheckpoint: (state) => store.appendRecord(sessionId, 'checkpoint', { source: 'jobloop', ...state }),
        onUsageRecord: (usage, iteration) => store.appendRecord(sessionId, 'usage', { ...usage, iteration }),
        onCompaction: (record) => store.appendRecord(sessionId, 'compaction', { ...record }),
      },
    );
    session.activeLoop = loop;

    let tokenBuffer = '';
    let streamedAny = false;
    const flushLine = (line: string, newline: boolean) => {
      if (!line) return;
      streamedAny = true;
      this.sessionUpdate(sessionId, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: newline ? `${line}\n` : line },
      });
    };

    try {
      const result = await loop.execute(
        promptText,
        (status) => {
          if (status.phase === 'tool_call' && status.toolCall) {
            const call = status.toolCall;
            const registration = getToolRegistration(call.tool);
            const rawPath = typeof call.args?.path === 'string' ? call.args.path : undefined;
            this.sessionUpdate(sessionId, {
              sessionUpdate: 'tool_call',
              toolCallId: call.id,
              title: getToolLabel(call.tool),
              kind: kindForPermission(registration?.permission),
              status: 'pending',
              ...(rawPath ? { locations: [{ path: path.resolve(session.cwd, rawPath) }] } : {}),
            });
          } else if (status.phase === 'tool_result' && status.toolResult) {
            const toolResult = status.toolResult;
            const text = truncateText(toolResult.error ?? toolResult.output ?? '', 4000);
            this.sessionUpdate(sessionId, {
              sessionUpdate: 'tool_call_update',
              toolCallId: toolResult.id,
              status: toolResult.error ? 'failed' : 'completed',
              content: text ? [{ type: 'content', content: { type: 'text', text } }] : [],
            });
          }
        },
        (token) => {
          tokenBuffer += token;
          let idx = tokenBuffer.indexOf('\n');
          while (idx >= 0) {
            flushLine(tokenBuffer.slice(0, idx), true);
            tokenBuffer = tokenBuffer.slice(idx + 1);
            idx = tokenBuffer.indexOf('\n');
          }
        },
        resumeFrom,
        promptImages.length ? promptImages : undefined,
      );
      if (tokenBuffer) flushLine(tokenBuffer, false);
      try {
        store.appendRecord(sessionId, 'message', { role: 'assistant', content: result.summary });
      } catch {
        /* best effort */
      }
      // Auto-title after the first exchange (#148): replaces the
      // directory-basename placeholder title when it is still in place.
      void maybeGenerateSessionTitle(store, sessionId, {
        forceTitleIfEquals: path.basename(session.cwd),
      });

      if (!streamedAny && result.summary) {
        this.sessionUpdate(sessionId, {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: result.summary },
        });
      }
      if (result.usage && result.usage.totalTokens > 0) {
        const llm = getLLMConfig();
        const info = resolveModelInfo(
          (session.modelOverride?.provider ?? llm.provider) as never,
          session.modelOverride?.modelId ?? llm.model ?? '',
        );
        this.sessionUpdate(sessionId, {
          sessionUpdate: 'usage_update',
          used: result.usage.totalTokens,
          size: info.contextWindow,
          cost: { amount: result.usage.costUsd, currency: 'USD' },
        });
      }
      const stopReason = session.cancelRequested ? 'cancelled' : 'end_turn';
      const response: Record<string, unknown> = { stopReason };
      if (result.usage) {
        response.usage = {
          inputTokens: result.usage.promptTokens,
          outputTokens: result.usage.completionTokens,
          totalTokens: result.usage.totalTokens,
        };
      }
      this.respond(id, response);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.respondError(id, -32603, message, session.cancelRequested ? undefined : { errorName: 'prompt_failed' });
    } finally {
      if (session.activeLoop === loop) session.activeLoop = undefined;
    }
  }
}

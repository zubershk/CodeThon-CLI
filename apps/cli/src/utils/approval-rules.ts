import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { canonicalProjectKey } from './config';
import { getCodeThonHome } from './home';
import { writeFileAtomic } from './file-utils';
import { loadLayeredConfig } from './layered-config';
import { CliApprovalPort, type ApprovalPort, type ApprovalPortRequest } from './approval-port';

/**
 * Durable permission rules + saved approvals (#124, P4-04): rules live
 * in `approvals.json` under CODETHON_HOME, scoped by canonical project
 * key (plus optional global rules). A matching **deny always wins**
 * over any allow — a saved allow can never override an explicit deny.
 * No match delegates to the wrapped ApprovalPort (interactive prompt
 * or fail-closed CLI port). Print mode bypasses this layer entirely
 * (its port denies unconditionally; rules never override that).
 *
 * Rule shape: {tool, pattern?, decision, scope, createdAt}. Pattern
 * matching (documented semantics):
 *  - targetPath / command strings are candidates;
 *  - `*` is a wildcard (anchored full match after normalization);
 *  - without wildcards: exact match, path-suffix match
 *    (`src/app.ts` matches `/repo/src/app.ts`), or command-prefix
 *    match on a token boundary for `run_command`.
 */

export type RuleDecision = 'allow' | 'deny';
export type RuleScope = 'project' | 'global';

/**
 * Declarative per-tool permissions (#284), from the layered
 * `codethon.jsonc` `permissions` section. Accepts either map form
 * (`{ "run_command": { "npm test": "allow", "*": "ask" }, "write_file": "deny" }`)
 * or array form (`[{ tool, pattern?, decision }]`). Matching uses the
 * same pattern semantics as saved rules; among all matching entries
 * deny beats allow beats ask - the same "deny always wins" principle
 * as `approvals.json`.
 */
export type PermissionDecision = 'allow' | 'ask' | 'deny';

export interface PermissionRule {
  tool: string;
  pattern?: string;
  decision: PermissionDecision;
}

export interface ApprovalRule {
  id: string;
  tool: string;
  pattern?: string;
  decision: RuleDecision;
  scope: RuleScope;
  projectKey?: string;
  createdAt: string;
}

export interface ApprovalRulesOptions {
  homeDir?: string;
  projectKey?: string;
  warn?: (msg: string) => void;
}

export function newRuleId(): string {
  return `rule-${crypto.randomBytes(4).toString('hex')}`;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, '/');
}

function wildcardRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.*+?^${}()|[\]\\]/g, (ch) => (ch === '*' ? '.*' : `\\${ch}`));
  return new RegExp(`^${escaped}$`);
}

/** Does a rule pattern match one candidate string (path or command)? */
export function matchRulePattern(pattern: string | undefined, candidate: string): boolean {
  if (!pattern) return true; // tool-wide rule
  const cand = normalizePath(candidate);
  const pat = normalizePath(pattern);
  if (pat.includes('*')) {
    return wildcardRegex(pat).test(cand) || wildcardRegex(pat).test(cand.split('/').slice(-2).join('/'));
  }
  if (cand === pat) return true;
  // Path-suffix match so project-relative patterns hit absolute targets.
  if (cand.endsWith(`/${pat}`) || cand === pat) return true;
  // Command-prefix match on a token boundary.
  if (cand.startsWith(pat) && (cand.length === pat.length || cand[pat.length] === ' ')) return true;
  return false;
}

/** Tool + optional pattern match, independent of a rule's decision. */
export function toolAndPatternMatch(tool: string, pattern: string | undefined, req: ApprovalPortRequest): boolean {
  if (tool !== '*' && tool !== req.tool) return false;
  if (!pattern) return true;
  const candidates = [req.targetPath, req.command].filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (candidates.length === 0) return !pattern;
  return candidates.some((c) => matchRulePattern(pattern, c));
}

export function ruleMatches(rule: ApprovalRule, req: ApprovalPortRequest): boolean {
  return toolAndPatternMatch(rule.tool, rule.pattern, req);
}

/** Derive a durable allow-rule pattern from an approved request. */
export function deriveAllowPattern(req: ApprovalPortRequest): string | undefined {
  if (req.command) {
    // First two tokens: `npm test`, `git push`, `echo/server-tool`, …
    const tokens = req.command.trim().split(/\s+/).filter(Boolean);
    return tokens.slice(0, 2).join(' ') || req.command;
  }
  if (req.targetPath) return normalizePath(req.targetPath);
  return undefined;
}

interface RulesFile {
  version: 1;
  rules: ApprovalRule[];
}

function isPermissionDecision(v: unknown): v is PermissionDecision {
  return v === 'allow' || v === 'ask' || v === 'deny';
}

/**
 * Parse + validate the layered `permissions` section (#284). Map
 * form: `{ "<tool>": "allow" | { "<pattern>": "deny", ... } }`.
 * Array form: `[{ tool, pattern?, decision }]`. Invalid entries are
 * silently dropped (config validation stays warn-and-fallback).
 */
export function parsePermissionsSection(raw: unknown): PermissionRule[] {
  const rules: PermissionRule[] = [];
  const push = (tool: unknown, pattern: unknown, decision: unknown) => {
    if (typeof tool !== 'string' || !tool.trim() || !isPermissionDecision(decision)) return;
    rules.push({
      tool: tool.trim(),
      ...(typeof pattern === 'string' && pattern.trim() ? { pattern: pattern.trim() } : {}),
      decision,
    });
  };

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      push(e.tool, e.pattern, e.decision);
    }
    return rules;
  }
  if (raw && typeof raw === 'object') {
    for (const [tool, value] of Object.entries(raw)) {
      if (typeof value === 'string') {
        push(tool, undefined, value);
      } else if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const [pattern, decision] of Object.entries(value)) push(tool, pattern, decision);
      }
    }
  }
  return rules;
}

/**
 * Evaluate declarative rules for one request. Deny always wins over
 * allow, and allow over ask - the same principle as saved rules -
 * regardless of pattern specificity.
 */
export function evaluatePermissionRules(rules: PermissionRule[], req: ApprovalPortRequest): PermissionDecision | null {
  const matched = rules.filter((r) => toolAndPatternMatch(r.tool, r.pattern, req));
  for (const decision of ['deny', 'allow', 'ask'] as PermissionDecision[]) {
    if (matched.some((r) => r.decision === decision)) return decision;
  }
  return null;
}

/** Load the declarative permission rules from layered config for a project (never throws). */
export function loadPermissionRules(
  cwd: string,
  opts: { homeDir?: string; warn?: (msg: string) => void } = {},
): PermissionRule[] {
  try {
    const { config } = loadLayeredConfig({ cwd, homeDir: opts.homeDir, warn: opts.warn });
    return parsePermissionsSection(config.permissions);
  } catch {
    return [];
  }
}

export class ApprovalRuleStore {
  private readonly filePath: string;
  readonly projectKey: string;
  private readonly warn: (msg: string) => void;

  constructor(options: ApprovalRulesOptions = {}) {
    const home = options.homeDir ?? getCodeThonHome();
    this.filePath = path.join(home, 'approvals.json');
    this.projectKey = options.projectKey ?? canonicalProjectKey();
    this.warn = options.warn ?? ((msg) => console.error(`[codethon] warning: ${msg}`));
  }

  load(): ApprovalRule[] {
    if (!fs.existsSync(this.filePath)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf-8')) as RulesFile;
      if (!parsed || parsed.version !== 1 || !Array.isArray(parsed.rules)) throw new Error('unexpected shape');
      return parsed.rules.filter(
        (r) =>
          r &&
          typeof r.id === 'string' &&
          typeof r.tool === 'string' &&
          (r.decision === 'allow' || r.decision === 'deny'),
      );
    } catch (err) {
      this.warn(
        `could not load ${this.filePath} (${err instanceof Error ? err.message : String(err)}); treating approvals as empty`,
      );
      return [];
    }
  }

  private save(rules: ApprovalRule[]): void {
    writeFileAtomic(this.filePath, JSON.stringify({ version: 1, rules } satisfies RulesFile, null, 2) + '\n');
  }

  /** Rules visible to this project (project-scoped + global), newest last. */
  visibleRules(): ApprovalRule[] {
    return this.load().filter((r) => r.scope === 'global' || r.projectKey === this.projectKey);
  }

  addRule(rule: Omit<ApprovalRule, 'id' | 'createdAt' | 'projectKey'> & { projectKey?: string }): ApprovalRule {
    const full: ApprovalRule = {
      ...rule,
      id: newRuleId(),
      createdAt: new Date().toISOString(),
      projectKey: rule.scope === 'project' ? (rule.projectKey ?? this.projectKey) : undefined,
    };
    const rules = this.load();
    rules.push(full);
    this.save(rules);
    return full;
  }

  /** Persist an allow rule derived from an approved request ("always"). */
  rememberApproval(req: ApprovalPortRequest, scope: RuleScope = 'project'): ApprovalRule {
    return this.addRule({
      tool: req.tool,
      pattern: deriveAllowPattern(req),
      decision: 'allow',
      scope,
    });
  }

  revoke(id: string): boolean {
    const rules = this.load();
    const next = rules.filter((r) => r.id !== id);
    if (next.length === rules.length) return false;
    this.save(next);
    return true;
  }

  /**
   * Evaluate rules for a request. Deny beats allow regardless of
   * order; within a decision class the earliest matching rule wins.
   */
  evaluate(req: ApprovalPortRequest): { decision: RuleDecision; rule: ApprovalRule } | null {
    const visible = this.visibleRules();
    for (const decision of ['deny', 'allow'] as RuleDecision[]) {
      const rule = visible.find((r) => r.decision === decision && ruleMatches(r, req));
      if (rule) return { decision, rule };
    }
    return null;
  }
}

/**
 * Default approval port for every tool path (#284): declarative
 * `codethon.jsonc` permissions, then saved approval rules, then the
 * interactive/fail-closed CLI port. One factory so no executor or
 * engine can bypass the policy engine.
 */
export function createDefaultApprovalPort(
  cwd: string = process.cwd(),
  opts: { homeDir?: string; projectKey?: string } = {},
): ApprovalPort {
  const ruleStore = new ApprovalRuleStore({
    homeDir: opts.homeDir,
    projectKey: opts.projectKey ?? canonicalProjectKey(cwd),
  });
  return new PolicyApprovalPort(new CliApprovalPort(), ruleStore, {
    permissions: loadPermissionRules(cwd),
  });
}

/**
 * ApprovalPort wrapper (#124): rule short-circuit (deny > allow >
 * delegate). `onRuleDecision` lets the runtime journal rule-based
 * outcomes so saved-approval decisions stay auditable.
 *
 * Declarative config rules (#284) are evaluated first: a config
 * deny/allow short-circuits everything, an explicit `ask` goes
 * straight to the inner port (bypassing remembered allows), and no
 * match falls through to the saved-rule store as before.
 */
export class PolicyApprovalPort implements ApprovalPort {
  constructor(
    private readonly inner: ApprovalPort,
    private readonly store: ApprovalRuleStore,
    private readonly opts?: {
      permissions?: PermissionRule[];
      onRuleDecision?: (req: ApprovalPortRequest, decision: RuleDecision, rule: ApprovalRule) => void;
    },
  ) {}

  async request(req: ApprovalPortRequest, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;

    const configDecision = this.opts?.permissions ? evaluatePermissionRules(this.opts.permissions, req) : null;
    if (configDecision === 'deny' || configDecision === 'allow') {
      this.opts?.onRuleDecision?.(req, configDecision, {
        id: 'config',
        tool: req.tool,
        decision: configDecision,
        scope: 'global',
        createdAt: '',
      });
      return configDecision === 'allow';
    }
    if (configDecision === 'ask') {
      // Explicit ask: always prompt, even if a saved allow exists.
      return this.inner.request(req, signal);
    }

    const hit = this.store.evaluate(req);
    if (hit) {
      this.opts?.onRuleDecision?.(req, hit.decision, hit.rule);
      return hit.decision === 'allow';
    }
    return this.inner.request(req, signal);
  }
}

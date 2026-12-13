import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { canonicalProjectKey } from './config';
import { getCodeThonHome } from './home';
import { writeFileAtomic } from './file-utils';
import type { ApprovalPort, ApprovalPortRequest } from './approval-port';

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

export function ruleMatches(rule: ApprovalRule, req: ApprovalPortRequest): boolean {
  if (rule.tool !== '*' && rule.tool !== req.tool) return false;
  if (!rule.pattern) return true;
  const candidates = [req.targetPath, req.command].filter((v): v is string => typeof v === 'string' && v.length > 0);
  if (candidates.length === 0) return !rule.pattern;
  return candidates.some((c) => matchRulePattern(rule.pattern, c));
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
 * ApprovalPort wrapper (#124): rule short-circuit (deny > allow >
 * delegate). `onRuleDecision` lets the runtime journal rule-based
 * outcomes so saved-approval decisions stay auditable.
 */
export class PolicyApprovalPort implements ApprovalPort {
  constructor(
    private readonly inner: ApprovalPort,
    private readonly store: ApprovalRuleStore,
    private readonly opts?: {
      onRuleDecision?: (req: ApprovalPortRequest, decision: RuleDecision, rule: ApprovalRule) => void;
    },
  ) {}

  async request(req: ApprovalPortRequest, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const hit = this.store.evaluate(req);
    if (hit) {
      this.opts?.onRuleDecision?.(req, hit.decision, hit.rule);
      return hit.decision === 'allow';
    }
    return this.inner.request(req, signal);
  }
}

import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalRuleStore,
  PolicyApprovalPort,
  deriveAllowPattern,
  matchRulePattern,
  ruleMatches,
  type ApprovalRule,
} from '../src/utils/approval-rules';
import type { ApprovalPort, ApprovalPortRequest } from '../src/utils/approval-port';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { ExecutionJournal } from '../src/journal/execution-journal';
import { approvalsCommand } from '../src/commands/approvals';

const tempDirs: string[] = [];
let home = '';

function makeHome(): string {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-rules-home-'));
  tempDirs.push(home);
  return home;
}

function req(patch: Partial<ApprovalPortRequest>): ApprovalPortRequest {
  return {
    id: 'a1',
    tool: 'write_file',
    permission: 'write',
    risk: 'medium',
    description: 'Modify: app.ts',
    details: 'd',
    ...patch,
  };
}

const tick = (): Promise<void> => new Promise((r) => setImmediate(r));

beforeEach(() => {
  makeHome();
});

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('rule pattern matching (#124)', () => {
  it('exact, suffix, prefix-token, and wildcard semantics', () => {
    expect(matchRulePattern('/repo/src/app.ts', '/repo/src/app.ts')).toBe(true);
    expect(matchRulePattern('src/app.ts', '/repo/src/app.ts')).toBe(true);
    expect(matchRulePattern('src/app.ts', '/repo/src/other.ts')).toBe(false);
    expect(matchRulePattern('npm test', 'npm test -- --watch')).toBe(true);
    expect(matchRulePattern('npm test', 'npm tester')).toBe(false);
    expect(matchRulePattern('src/*.ts', '/repo/src/app.ts')).toBe(true);
    expect(matchRulePattern('src/*.ts', '/repo/src/app.js')).toBe(false);
    expect(matchRulePattern('*.gen.ts', '/repo/src/x.gen.ts')).toBe(true);
  });

  it('tool must match (or *) and pattern matches any candidate field', () => {
    const rule: ApprovalRule = {
      id: 'r1',
      tool: 'run_command',
      pattern: 'npm test',
      decision: 'allow',
      scope: 'project',
      projectKey: 'p',
      createdAt: '2026-01-01T00:00:00.000Z',
    };
    expect(ruleMatches(rule, req({ tool: 'run_command', command: 'npm test run' }))).toBe(true);
    expect(ruleMatches(rule, req({ tool: 'write_file', targetPath: 'npm test' }))).toBe(false);
    expect(ruleMatches({ ...rule, tool: '*' }, req({ tool: 'run_command', command: 'npm test' }))).toBe(true);
  });

  it('deriveAllowPattern: command first-two-tokens, else normalized path', () => {
    expect(deriveAllowPattern(req({ tool: 'run_command', command: 'npm test -- --watch' }))).toBe('npm test');
    expect(deriveAllowPattern(req({ tool: 'run_command', command: 'git push origin main' }))).toBe('git push');
    expect(deriveAllowPattern(req({ targetPath: 'C:\\repo\\src\\app.ts' }))).toBe('C:/repo/src/app.ts');
  });
});

describe('ApprovalRuleStore (#124)', () => {
  it('round-trips rules; project scoping isolates; global visible everywhere', () => {
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'proj-a' });
    const allow = store.addRule({ tool: 'write_file', pattern: 'src/app.ts', decision: 'allow', scope: 'project' });
    store.addRule({ tool: 'run_command', pattern: 'rm', decision: 'deny', scope: 'global' });

    const reread = new ApprovalRuleStore({ homeDir: home, projectKey: 'proj-a' });
    expect(reread.visibleRules()).toHaveLength(2);

    const other = new ApprovalRuleStore({ homeDir: home, projectKey: 'proj-b' });
    const otherRules = other.visibleRules();
    expect(otherRules).toHaveLength(1);
    expect(otherRules[0].scope).toBe('global');

    expect(reread.revoke(allow.id)).toBe(true);
    expect(reread.revoke(allow.id)).toBe(false);
    expect(new ApprovalRuleStore({ homeDir: home, projectKey: 'proj-a' }).visibleRules()).toHaveLength(1);
  });

  it('deny beats allow regardless of insertion order', () => {
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'proj-a' });
    store.addRule({ tool: 'write_file', pattern: 'src/app.ts', decision: 'allow', scope: 'project' });
    const deny = store.addRule({ tool: 'write_file', pattern: 'src/*', decision: 'deny', scope: 'project' });
    const hit = store.evaluate(req({ targetPath: '/repo/src/app.ts' }));
    expect(hit?.decision).toBe('deny');
    expect(hit?.rule.id).toBe(deny.id);
  });

  it('corrupt rule file loads as empty with a warning', () => {
    fs.writeFileSync(path.join(home, 'approvals.json'), '{broken', 'utf-8');
    const warnings: string[] = [];
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'p', warn: (m) => warnings.push(m) });
    expect(store.visibleRules()).toEqual([]);
    expect(warnings.length).toBe(1);
  });

  it('rememberApproval persists a derived allow rule', () => {
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'proj-a' });
    const rule = store.rememberApproval(
      req({ tool: 'run_command', command: 'npm test --watch', permission: 'execute' }),
    );
    expect(rule.pattern).toBe('npm test');
    const hit = store.evaluate(req({ tool: 'run_command', command: 'npm test --coverage', permission: 'execute' }));
    expect(hit?.decision).toBe('allow');
  });
});

describe('PolicyApprovalPort (#124)', () => {
  it('deny short-circuits false, allow short-circuits true, miss delegates', async () => {
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'proj-a' });
    store.addRule({ tool: 'write_file', pattern: 'src/data.ts', decision: 'deny', scope: 'project' });
    store.addRule({ tool: 'run_command', pattern: 'npm test', decision: 'allow', scope: 'project' });

    const decisions: string[] = [];
    let innerCalls = 0;
    const inner: ApprovalPort = {
      request: async () => {
        innerCalls++;
        return true;
      },
    };
    const port = new PolicyApprovalPort(inner, store, {
      onRuleDecision: (r, d, rule) => decisions.push(`${d}:${rule.id}`),
    });

    expect(await port.request(req({ targetPath: '/repo/src/data.ts' }))).toBe(false);
    expect(await port.request(req({ tool: 'run_command', command: 'npm test run', permission: 'execute' }))).toBe(true);
    expect(innerCalls).toBe(0);
    expect(decisions).toHaveLength(2);

    expect(await port.request(req({ targetPath: '/repo/src/other.ts' }))).toBe(true); // delegated
    expect(innerCalls).toBe(1);
  });
});

describe('runtime always / reject-all (#124)', () => {
  function setupRuntime() {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-rules-runtime-'));
    tempDirs.push(cwd);
    const runtime = new AgentRuntime({ cwd, command: 'execute', goal: 'demo' });
    runtime.attachPresenter({ renderApprovalRequest: () => {} } as any);
    runtime.attachInputArbiter();
    return { cwd, runtime };
  }

  it('"always" grants and fires the remember callback with the request', async () => {
    const { runtime } = setupRuntime();
    const remembered: ApprovalPortRequest[] = [];
    runtime.onApprovalRemembered = (r) => remembered.push(r);
    const pending = runtime.approvalPort.request(
      req({ tool: 'run_command', command: 'npm test', permission: 'execute' }),
    );
    await tick();
    expect(runtime.answerPendingApproval('always')).toBe(true);
    await expect(pending).resolves.toBe(true);
    expect(remembered).toHaveLength(1);
    expect(remembered[0].tool).toBe('run_command');
    runtime.detachInputArbiter();
  });

  it('reject-all settles every pending approval denied', async () => {
    const { cwd, runtime } = setupRuntime();
    const p1 = runtime.approvalPort.request(req({ id: 'a1' }));
    const p2 = runtime.approvalPort.request(req({ id: 'a2', targetPath: '/repo/src/other.ts' }));
    await tick();
    expect(runtime.hasPendingApproval()).toBe(true);
    expect(runtime.answerPendingApproval('reject-all')).toBe(true);
    await expect(p1).resolves.toBe(false);
    await expect(p2).resolves.toBe(false);
    expect(runtime.hasPendingApproval()).toBe(false);

    const events = ExecutionJournal.readEvents(cwd, runtime.meta.runId);
    const denied = events.filter((e) => e.type === 'APPROVAL_DENIED');
    expect(denied).toHaveLength(2);
    runtime.detachInputArbiter();
  });

  it('rule-resolved decisions journal with allowed-by-rule outcome', async () => {
    const { cwd, runtime } = setupRuntime();
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'proj-a' });
    const allowed = store.addRule({ tool: 'write_file', pattern: 'src/app.ts', decision: 'allow', scope: 'project' });
    const port = new PolicyApprovalPort(runtime.approvalPort, store, {
      onRuleDecision: (r, d, rule) => runtime.emitApprovalRuleResolved(r, d === 'allow', rule.id),
    });
    // Bypass runtime.approvalPort's own emit: rule hit resolves before
    // delegation, and the callback journals the outcome.
    const granted = await port.request(req({ targetPath: '/repo/src/app.ts' }));
    expect(granted).toBe(true);

    const events = ExecutionJournal.readEvents(cwd, runtime.meta.runId);
    const grantedEvent = events.find((e) => e.type === 'APPROVAL_GRANTED');
    expect(grantedEvent).toBeDefined();
    expect((grantedEvent!.data as any).outcome).toBe('allowed-by-rule');
    expect((grantedEvent!.data as any).ruleId).toBe(allowed.id);
    runtime.detachInputArbiter();
  });
});

describe('approvals command (#124)', () => {
  it('list shows rules; revoke removes exactly one; missing id fails', async () => {
    const suiteHome = process.env.CODETHON_HOME;
    process.env.CODETHON_HOME = home;
    try {
      const store = new ApprovalRuleStore({ homeDir: home });
      const a = store.addRule({ tool: 'run_command', pattern: 'npm test', decision: 'allow', scope: 'project' });
      store.addRule({ tool: 'write_file', pattern: 'src/x.ts', decision: 'deny', scope: 'project' });

      const chunks: string[] = [];
      const originalStdoutWrite = process.stdout.write.bind(process.stdout);
      (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
        chunks.push(String(chunk));
        const cb = rest.find((r: any) => typeof r === 'function');
        if (cb) cb();
        return true;
      };
      let listResult;
      try {
        listResult = await approvalsCommand([]);
      } finally {
        (process.stdout as any).write = originalStdoutWrite;
      }
      expect(listResult.success).toBe(true);
      expect(chunks.join('')).toContain(a.id);

      expect((await approvalsCommand(['revoke', a.id])).success).toBe(true);
      expect(store.visibleRules()).toHaveLength(1);
      expect((await approvalsCommand(['revoke', 'rule-nonexistent'])).success).toBe(false);
      expect((await approvalsCommand(['revoke'])).success).toBe(false);
      expect((await approvalsCommand(['bogus'])).success).toBe(false);
    } finally {
      if (suiteHome === undefined) delete process.env.CODETHON_HOME;
      else process.env.CODETHON_HOME = suiteHome;
    }
  });
});

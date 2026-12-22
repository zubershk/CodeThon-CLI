import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ApprovalRuleStore,
  createDefaultApprovalPort,
  evaluatePermissionRules,
  loadPermissionRules,
  parsePermissionsSection,
  PolicyApprovalPort,
  type PermissionRule,
} from '../src/utils/approval-rules';
import { canonicalProjectKey } from '../src/utils/config';
import type { ApprovalPortRequest } from '../src/utils/approval-port';

const tempDirs: string[] = [];
let home = '';

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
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

beforeEach(() => {
  home = tempDir('codethon-perms-home-');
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

describe('parsePermissionsSection (#284)', () => {
  it('map form: tool→decision and tool→pattern→decision', () => {
    expect(parsePermissionsSection({ write_file: 'deny', run_command: { 'npm test': 'allow', '*': 'ask' } })).toEqual([
      { tool: 'write_file', decision: 'deny' },
      { tool: 'run_command', pattern: 'npm test', decision: 'allow' },
      { tool: 'run_command', pattern: '*', decision: 'ask' },
    ]);
  });

  it('array form, invalid entries dropped', () => {
    expect(
      parsePermissionsSection([
        { tool: 'read_file', decision: 'allow' },
        { tool: 'write_file', pattern: 'src/*', decision: 'nope' },
        { decision: 'deny' },
        'junk',
      ]),
    ).toEqual([{ tool: 'read_file', decision: 'allow' }]);
  });

  it('non-object sections parse as empty', () => {
    expect(parsePermissionsSection(undefined)).toEqual([]);
    expect(parsePermissionsSection('allow')).toEqual([]);
  });
});

describe('evaluatePermissionRules (#284)', () => {
  const rules: PermissionRule[] = [
    { tool: 'run_command', pattern: 'npm *', decision: 'allow' },
    { tool: 'run_command', pattern: 'npm publish', decision: 'deny' },
    { tool: '*', pattern: '*', decision: 'ask' },
  ];

  it('deny beats allow beats ask regardless of specificity', () => {
    expect(evaluatePermissionRules(rules, req({ tool: 'run_command', command: 'npm publish --access public' }))).toBe(
      'deny',
    );
    expect(evaluatePermissionRules(rules, req({ tool: 'run_command', command: 'npm test' }))).toBe('allow');
    expect(
      evaluatePermissionRules([{ tool: '*', pattern: '*', decision: 'ask' }], req({ targetPath: '/repo/x.ts' })),
    ).toBe('ask');
  });

  it('returns null when nothing matches', () => {
    expect(evaluatePermissionRules([{ tool: 'read_file', decision: 'allow' }], req({}))).toBeNull();
  });
});

describe('loadPermissionRules (#284)', () => {
  it('reads global + project layers with project values winning', () => {
    const project = tempDir('codethon-perms-project-');
    fs.writeFileSync(
      path.join(home, 'codethon.jsonc'),
      JSON.stringify({ permissions: { write_file: 'deny', read_file: 'allow' } }),
    );
    fs.mkdirSync(path.join(project, '.codethon'), { recursive: true });
    fs.writeFileSync(
      path.join(project, '.codethon', 'codethon.jsonc'),
      JSON.stringify({ permissions: { write_file: 'ask' } }),
    );

    const rules = loadPermissionRules(project, { homeDir: home });
    expect(rules).toContainEqual({ tool: 'write_file', decision: 'ask' });
    expect(rules).toContainEqual({ tool: 'read_file', decision: 'allow' });
  });

  it('never throws on malformed config', () => {
    const project = tempDir('codethon-perms-bad-');
    fs.mkdirSync(path.join(project, '.codethon'), { recursive: true });
    fs.writeFileSync(path.join(project, '.codethon', 'codethon.jsonc'), '{not jsonc');
    expect(loadPermissionRules(project, { homeDir: home })).toEqual([]);
  });
});

describe('PolicyApprovalPort with declarative rules (#284)', () => {
  it('config deny beats a saved allow', async () => {
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'p' });
    store.addRule({ tool: 'write_file', decision: 'allow', scope: 'project' });
    const port = new PolicyApprovalPort({ request: async () => true }, store, {
      permissions: [{ tool: 'write_file', decision: 'deny' }],
    });
    expect(await port.request(req({ tool: 'write_file', targetPath: '/repo/a.ts' }))).toBe(false);
  });

  it('config allow short-circuits the inner port and journals the config id', async () => {
    let inner = 0;
    const ids: string[] = [];
    const port = new PolicyApprovalPort(
      {
        request: async () => {
          inner++;
          return false;
        },
      },
      new ApprovalRuleStore({ homeDir: home, projectKey: 'p' }),
      {
        permissions: [{ tool: 'run_command', pattern: 'npm test', decision: 'allow' }],
        onRuleDecision: (_r, _d, rule) => ids.push(rule.id),
      },
    );
    expect(await port.request(req({ tool: 'run_command', command: 'npm test' }))).toBe(true);
    expect(inner).toBe(0);
    expect(ids).toEqual(['config']);
  });

  it('explicit ask bypasses saved allows and prompts the inner port', async () => {
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'p' });
    store.addRule({ tool: 'write_file', decision: 'allow', scope: 'project' });
    let inner = 0;
    const port = new PolicyApprovalPort(
      {
        request: async () => {
          inner++;
          return false;
        },
      },
      store,
      { permissions: [{ tool: 'write_file', decision: 'ask' }] },
    );
    expect(await port.request(req({ tool: 'write_file' }))).toBe(false);
    expect(inner).toBe(1);
  });

  it('no config match falls back to saved rules', async () => {
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: 'p' });
    store.addRule({ tool: 'write_file', decision: 'deny', scope: 'project' });
    const port = new PolicyApprovalPort({ request: async () => true }, store, {
      permissions: [{ tool: 'run_command', decision: 'allow' }],
    });
    expect(await port.request(req({ tool: 'write_file' }))).toBe(false);
  });
});

describe('createDefaultApprovalPort (#284)', () => {
  it('applies declarative permissions from the project config', async () => {
    const project = tempDir('codethon-default-port-');
    fs.mkdirSync(path.join(project, '.codethon'), { recursive: true });
    fs.writeFileSync(
      path.join(project, '.codethon', 'codethon.jsonc'),
      JSON.stringify({ permissions: { write_file: 'allow', run_command: 'deny' } }),
    );
    const port = createDefaultApprovalPort(project, { homeDir: home, projectKey: 'p' });
    expect(await port.request(req({ tool: 'write_file' }))).toBe(true);
    expect(await port.request(req({ tool: 'run_command', command: 'npm test' }))).toBe(false);
  });

  it('honors saved allow rules when config has no match', async () => {
    const project = tempDir('codethon-default-port2-');
    const store = new ApprovalRuleStore({ homeDir: home, projectKey: canonicalProjectKey(project) });
    store.addRule({ tool: 'read_file', decision: 'allow', scope: 'project' });
    const port = createDefaultApprovalPort(project, { homeDir: home });
    expect(await port.request(req({ tool: 'read_file', targetPath: '/repo/x.ts' }))).toBe(true);
  });
});

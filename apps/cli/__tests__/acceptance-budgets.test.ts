import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  responses: [] as string[],
  generateCalls: 0,
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'gpt-4o',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'openai',
    supportsTools: false,
    getCost: (input: number, output: number) => (input + output) / 1_000_000,
    generate: async () => {
      mockState.generateCalls++;
      return {
        content: mockState.responses.shift() || 'DONE: fallback',
        usage: { promptTokens: 900, completionTokens: 200, totalTokens: 1100 },
      };
    },
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { ExecutionLedger } from '../src/cil/execution-ledger';
import { JobLoop } from '../src/cil/job-loop';
import { getCodeThonHome } from '../src/utils/home';
import { canonicalProjectKey } from '../src/utils/config';

let tmp: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-acceptance-'));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  mockState.responses = [];
  mockState.generateCalls = 0;
});

function writeResult(pathArg: string) {
  return { id: '1', tool: 'write_file', output: `Wrote ${pathArg} (3 bytes)`, elapsed: 0 };
}

describe('ledger required verification commands', () => {
  it('rejects completion until the project-defined verification command succeeds', () => {
    const ledger = new ExecutionLedger('build the project and add a readme file', ['npm run build']);
    ledger.recordResult(writeResult('README.md'));
    ledger.recordResult({ id: '2', tool: 'run_command', output: 'v20.0.0', elapsed: 0 }, 'npm --version');

    expect(ledger.evaluateCompletion(1)).toBeNull();
    expect(ledger.missingEvidence().join('\n')).toContain('npm run build');

    ledger.recordResult({ id: '3', tool: 'run_command', output: 'build ok', elapsed: 0 }, 'npm run build');
    const receipt = ledger.evaluateCompletion(1);
    expect(receipt?.reason).toBe('verified_workflow');
    expect(ledger.missingEvidence()).toEqual([]);
  });

  it('any successful verifier still counts when no commands are required', () => {
    const ledger = new ExecutionLedger('build the project and add a readme file');
    ledger.recordResult(writeResult('README.md'));
    ledger.recordResult({ id: '2', tool: 'run_command', output: 'ok', elapsed: 0 }, 'npm --version');
    expect(ledger.evaluateCompletion(1)?.reason).toBe('verified_workflow');
  });

  it('names required commands in the evidence prompt', () => {
    const ledger = new ExecutionLedger('build the project', ['npm run build', 'npm test']);
    expect(ledger.evidencePrompt()).toContain('Required verification commands: npm run build, npm test');
  });

  it('never completes with zero artifacts, even after a successful verifier', () => {
    const ledger = new ExecutionLedger('build the project');
    ledger.recordResult({ id: '1', tool: 'run_command', output: 'ok', elapsed: 0 }, 'npm test');
    expect(ledger.evaluateCompletion(1)).toBeNull();
    expect(ledger.missingEvidence().join('\n')).toContain('no files have been written yet');
  });

  it('artifact-only completion: requested deliverable written, no verification intent', () => {
    const ledger = new ExecutionLedger('create a readme file');
    ledger.recordResult({ id: '1', tool: 'edit_file', output: 'Edited README.md (1 replacement)', elapsed: 0 });
    expect(ledger.evaluateCompletion(1)?.reason).toBe('artifact_verified');
    expect(ledger.missingEvidence()).toEqual([]);
  });

  it('a failed verification blocks completion until a later success clears it', () => {
    const ledger = new ExecutionLedger('build the project and add a readme file');
    ledger.recordResult(writeResult('README.md'));
    ledger.recordResult({ id: '2', tool: 'run_command', output: '', error: 'exit 1', elapsed: 0 }, 'npm run build');
    expect(ledger.evaluateCompletion(1)).toBeNull();
    expect(ledger.missingEvidence().join('\n')).toContain('unresolved errors');
    ledger.recordResult({ id: '3', tool: 'run_command', output: 'build ok', elapsed: 0 }, 'npm run build');
    expect(ledger.evaluateCompletion(1)?.reason).toBe('verified_workflow');
  });

  it('dry-run writes do not count as delivered artifacts', () => {
    const ledger = new ExecutionLedger('create a readme file');
    ledger.recordResult({
      id: '1',
      tool: 'write_file',
      output: '[DRY RUN] Would write README.md (3 bytes)',
      elapsed: 0,
    });
    expect(ledger.evaluateCompletion(1)).toBeNull();
  });
});

describe('JobLoop budgets', () => {
  it('stops with a budget summary when token usage exceeds maxTokens', async () => {
    const work = path.join(tmp, 'budget-project');
    fs.mkdirSync(work, { recursive: true });
    mockState.responses = [
      'TOOL_CALL: {"id":"1","tool":"read_file","args":{"path":"missing-a.txt"}}',
      'TOOL_CALL: {"id":"2","tool":"read_file","args":{"path":"missing-b.txt"}}',
    ];
    const key = crypto.createHash('sha256').update(canonicalProjectKey(work)).digest('hex').slice(0, 16);
    const checkpointPath = path.join(getCodeThonHome(), 'checkpoints', `execute-${key}.json`);

    const loop = new JobLoop(work, 5, false, false, false, { maxTokens: 1000 });
    const result = await loop.execute('read the missing files a1.txt and b2.txt');

    expect(result.success).toBe(false);
    expect(result.summary).toContain('Budget exhausted');
    expect(result.summary).toContain('maxTokens 1000');
    expect(result.iterations).toBe(1);
    expect(mockState.generateCalls).toBe(1);
    expect(fs.existsSync(checkpointPath)).toBe(false);
  });
});

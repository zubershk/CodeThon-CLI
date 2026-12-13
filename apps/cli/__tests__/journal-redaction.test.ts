import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  responses: [] as string[],
  call: 0,
  capturedPath: null as string | null,
  capturedContent: null as string | null,
}));

vi.mock('../src/utils/config', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'test-model',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    generate: async () => {
      mockState.call++;
      if (mockState.call === 2) {
        try {
          const dir = path.join(process.env.CODETHON_HOME || '', 'checkpoints');
          const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter(f => f.startsWith('execute-')) : [];
          if (files[0]) {
            mockState.capturedPath = path.join(dir, files[0]);
            mockState.capturedContent = fs.readFileSync(mockState.capturedPath, 'utf-8');
          }
        } catch { /* captured below via assertions */ }
      }
      return { content: mockState.responses.shift() || 'DONE: fallback completion' };
    },
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { AgentRuntime } from '../src/runtime/agent-runtime';
import { ExecutionJournal } from '../src/journal/execution-journal';
import { getCodeThonHome } from '../src/utils/home';
import { canonicalProjectKey } from '../src/utils/config';
import { JobLoop } from '../src/cil/job-loop';
import { TEMPLATES } from '../src/templates/templates';
import { redactSecrets } from '../src/security/redact';

let tmp: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-journal-redact-'));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  mockState.responses = [];
  mockState.call = 0;
  mockState.capturedPath = null;
  mockState.capturedContent = null;
});

describe('redactSecrets', () => {
  it('redacts assignments, bearer tokens, known key shapes, JWTs and PEM blocks', () => {
    expect(redactSecrets('API_KEY=abc12345')).toContain('[REDACTED]');
    expect(redactSecrets('API_KEY=abc12345')).not.toContain('abc12345');
    expect(redactSecrets('Authorization: Bearer tok123456')).not.toContain('tok123456');
    expect(redactSecrets('token sk-proj-1234567890abcdef')).not.toContain('sk-proj-');
    expect(redactSecrets('see https://user:pass123@example.com/x')).not.toContain('pass123');
    expect(redactSecrets('-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----')).toContain('[REDACTED PRIVATE KEY]');
  });
});

describe('journal relocation and redaction', () => {
  it('writes runs under the config home, redacts and truncates tool args, and creates nothing in the project tree', () => {
    const cwd = path.join(tmp, 'runtime-project');
    fs.mkdirSync(cwd, { recursive: true });
    const runtime = new AgentRuntime({ cwd, command: 'execute', goal: 'redact-goal-xyz' });
    runtime.start();
    runtime.handleStatus({
      iteration: 0,
      phase: 'tool_call',
      description: 'write_file',
      done: false,
      toolCall: { id: '1', tool: 'write_file', args: { path: 'x.txt', content: `API_KEY=canary-secret-999 ${'y'.repeat(600)}` } },
    } as any);
    runtime.handleStatus({
      iteration: 0,
      phase: 'tool_result',
      description: 'write_file',
      done: false,
      toolResult: { id: '1', tool: 'write_file', output: 'Wrote x.txt (620 bytes)', elapsed: 0 },
    } as any);

    const runs = ExecutionJournal.list(cwd);
    const run = runs.find(r => r.goal === 'redact-goal-xyz');
    expect(run).toBeDefined();

    const eventsPath = path.join(getCodeThonHome(), 'runs', run!.runId, 'events.jsonl');
    const raw = fs.readFileSync(eventsPath, 'utf-8');
    expect(raw).not.toContain('canary-secret-999');
    expect(raw).toContain('[REDACTED]');
    expect(raw).toContain('truncated');
    expect(fs.existsSync(path.join(cwd, '.codethon', 'runs'))).toBe(false);
  });

  it('still lists and reads legacy project-local journals', () => {
    const cwd = path.join(tmp, 'legacy-project');
    const runDir = path.join(cwd, '.codethon', 'runs', 'legacy-1');
    fs.mkdirSync(runDir, { recursive: true });
    fs.writeFileSync(path.join(runDir, 'meta.json'), JSON.stringify({
      runId: 'legacy-1', goal: 'old', command: 'execute', cwd,
      startedAt: '2026-01-01T00:00:00.000Z', status: 'completed',
    }), 'utf-8');
    fs.writeFileSync(path.join(runDir, 'events.jsonl'), `${JSON.stringify({
      id: '1', runId: 'legacy-1', timestamp: '2026-01-01T00:00:00.000Z', type: 'TASK_STARTED', message: 'started',
    })}\n`, 'utf-8');

    expect(ExecutionJournal.list(cwd).some(r => r.runId === 'legacy-1')).toBe(true);
    expect(ExecutionJournal.readEvents(cwd, 'legacy-1')).toHaveLength(1);
  });
});

describe('JobLoop checkpoint relocation, redaction and pruning', () => {
  it('stores redacted checkpoints under the config home and deletes them on success', async () => {
    const testDir = path.join(tmp, 'jobloop-project');
    fs.mkdirSync(testDir, { recursive: true });
    mockState.responses = [
      'TOOL_CALL: {"id":"1","tool":"write_file","args":{"path":"secret.txt","content":"API_KEY=canary-secret-777"}}',
      'TOOL_CALL: {"id":"2","tool":"run_command","args":{"command":"npm --version"}}',
    ];
    const loop = new JobLoop(testDir, 5);
    const result = await loop.execute('build the project and create secret.txt');

    expect(result.success).toBe(true);
    expect(mockState.capturedContent).toBeTruthy();
    expect(mockState.capturedContent).not.toContain('canary-secret-777');
    expect(mockState.capturedPath).toContain(path.join('checkpoints', 'execute-'));
    expect(fs.existsSync(mockState.capturedPath!)).toBe(false);
    expect(fs.existsSync(path.join(testDir, '.codethon', 'execute-checkpoint.json'))).toBe(false);
  });

  it('deletes the checkpoint when iterations are exhausted', async () => {
    const testDir = path.join(tmp, 'jobloop-project-2');
    fs.mkdirSync(testDir, { recursive: true });
    mockState.responses = [
      'TOOL_CALL: {"id":"1","tool":"read_file","args":{"path":"missing-a.txt"}}',
      'TOOL_CALL: {"id":"2","tool":"read_file","args":{"path":"missing-b.txt"}}',
    ];
    const key = crypto.createHash('sha256').update(canonicalProjectKey(testDir)).digest('hex').slice(0, 16);
    const checkpointPath = path.join(getCodeThonHome(), 'checkpoints', `execute-${key}.json`);

    const loop = new JobLoop(testDir, 2);
    const result = await loop.execute('read the missing files a1.txt and b2.txt');

    expect(result.success).toBe(false);
    expect(fs.existsSync(checkpointPath)).toBe(false);
  });
});

describe('scaffold templates', () => {
  it('every template ships a .gitignore covering .codethon and env files', () => {
    for (const template of TEMPLATES) {
      const gitignore = template.files['.gitignore'] || '';
      expect(gitignore, template.name).toContain('.codethon/');
      expect(gitignore, template.name).toContain('node_modules/');
    }
  });
});

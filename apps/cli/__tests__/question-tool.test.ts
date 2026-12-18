import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Structured question tool (#195): options + optional multiple-select +
 * free-form fallback, driven through the scripted prompt layer.
 * TTY flags are stubbed because the prompt functions are faked.
 */

const promptState = vi.hoisted(() => ({
  selectImpl: null as null | ((opts: any) => Promise<any>),
  multiImpl: null as null | ((opts: any) => Promise<any>),
  inputImpl: null as null | ((opts: any) => Promise<any>),
}));

vi.mock('../src/utils/prompt', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/prompt')>();
  return {
    ...actual,
    promptSelect: (opts: any) => promptState.selectImpl?.(opts) ?? Promise.reject(new Error('no selectImpl')),
    promptMultiSelect: (opts: any) => promptState.multiImpl?.(opts) ?? Promise.reject(new Error('no multiImpl')),
    promptInput: (opts: any) => promptState.inputImpl?.(opts) ?? Promise.reject(new Error('no inputImpl')),
  };
});

import { ToolExecutor, getToolRegistration, listToolRegistrations } from '../src/cil/tools';

let tmp: string;
let project: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-question-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function setTTY(stdinTty: boolean, stdoutTty: boolean): void {
  Object.defineProperty(process.stdin, 'isTTY', { value: stdinTty, configurable: true });
  Object.defineProperty(process.stdout, 'isTTY', { value: stdoutTty, configurable: true });
}

beforeEach(() => {
  promptState.selectImpl = null;
  promptState.multiImpl = null;
  promptState.inputImpl = null;
  setTTY(true, true);
});

afterEach(() => {
  setTTY(false, false);
});

function executor(): ToolExecutor {
  return new ToolExecutor(project);
}

const DB_QUESTION = {
  header: 'Database',
  question: 'Which database should we use?',
  options: [
    { label: 'Postgres', description: 'Relational, boring, proven' },
    { label: 'SQLite', description: 'Zero-config local file' },
  ],
};

describe('question tool (#195)', () => {
  it('is registered as an interaction tool', () => {
    const reg = getToolRegistration('question');
    expect(reg).toBeDefined();
    expect(reg!.permission).toBe('interaction');
    expect(reg!.parallelSafe).toBe(false);
    expect(listToolRegistrations().some((r) => r.name === 'question')).toBe(true);
  });

  it('single-select returns the chosen label as structured JSON', async () => {
    promptState.selectImpl = async () => 'Postgres';
    const result = await executor().execute({
      id: 'q1',
      tool: 'question',
      args: { questions: [DB_QUESTION] },
    });
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    expect(parsed.success).toBe(true);
    expect(parsed.answers).toHaveLength(1);
    expect(parsed.answers[0].header).toBe('Database');
    expect(parsed.answers[0].selected).toEqual(['Postgres']);
  });

  it('multiple-select returns all chosen labels', async () => {
    promptState.multiImpl = async () => ['a', 'c'];
    const result = await executor().execute({
      id: 'q2',
      tool: 'question',
      args: {
        questions: [
          {
            header: 'Features',
            question: 'Which features?',
            multiple: true,
            options: [{ label: 'a' }, { label: 'b' }, { label: 'c' }],
          },
        ],
      },
    });
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    expect(parsed.answers[0].selected).toEqual(['a', 'c']);
  });

  it('offers a free-form fallback and returns typed text as custom', async () => {
    promptState.selectImpl = async ({ choices }: any) => {
      const custom = choices.find((c: any) => /type your own/i.test(c.name));
      if (!custom) throw new Error('no free-form choice offered');
      return custom.value;
    };
    promptState.inputImpl = async () => 'Cassandra';
    const result = await executor().execute({
      id: 'q3',
      tool: 'question',
      args: { questions: [DB_QUESTION] },
    });
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    expect(parsed.answers[0].custom).toBe('Cassandra');
    expect(parsed.answers[0].selected).toEqual([]);
  });

  it('asks multiple questions in order', async () => {
    const seen: string[] = [];
    promptState.selectImpl = async ({ message }: any) => {
      seen.push(message);
      return 'Postgres';
    };
    const result = await executor().execute({
      id: 'q4',
      tool: 'question',
      args: {
        questions: [DB_QUESTION, { header: 'Cache', question: 'Cache?', options: [{ label: 'Redis' }] }],
      },
    });
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    expect(parsed.answers.map((a: any) => a.header)).toEqual(['Database', 'Cache']);
    expect(seen).toHaveLength(2);
  });

  it('rejects missing or malformed questions without prompting', async () => {
    promptState.selectImpl = async () => 'Postgres';
    const missing = await executor().execute({ id: 'q5', tool: 'question', args: {} });
    expect(missing.output).toContain('"success":false');
    expect(missing.output).toMatch(/questions/);

    const malformed = await executor().execute({
      id: 'q6',
      tool: 'question',
      args: { questions: [{ header: 'X', question: 'Y?', options: [{ description: 'no label' }] }] },
    });
    expect(malformed.output).toContain('"success":false');
    expect(malformed.output).toMatch(/options|label/);
  });

  it('fails cleanly without a terminal', async () => {
    setTTY(false, false);
    const result = await executor().execute({ id: 'q7', tool: 'question', args: { questions: [DB_QUESTION] } });
    expect(result.error).toContain('non-interactive');
  });

  it('maps prompt cancellation to a clean error', async () => {
    promptState.selectImpl = async () => {
      throw Object.assign(new Error('Prompt cancelled'), { name: 'PromptCancelledError' });
    };
    const result = await executor().execute({ id: 'q8', tool: 'question', args: { questions: [DB_QUESTION] } });
    expect(result.error).toContain('cancelled');
  });
});

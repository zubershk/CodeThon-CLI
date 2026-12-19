import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = { content?: string; usage?: Usage; toolCall?: { id: string; tool: string; args: Record<string, unknown> } };

const mockState = vi.hoisted(() => ({ turns: [] as Turn[], captured: [] as string[][] }));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: 'openai' as const,
      apiKey: 'test-key',
      model: 'gpt-4o-mini',
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

vi.mock('../src/llm/index', () => ({
  createProvider: () => ({
    name: 'mock',
    supportsTools: true,
    getCost: () => 0,
    streamEvents: async function* (req: { messages: Array<{ content: string }> }) {
      mockState.captured.push(req.messages.map((m) => m.content));
      const turn = mockState.turns.shift() ?? { content: 'DONE: fallback' };
      if (turn.toolCall) {
        yield {
          type: 'tool-call',
          toolCallId: turn.toolCall.id,
          toolName: turn.toolCall.tool,
          input: turn.toolCall.args,
        };
      }
      if (turn.content) yield { type: 'text', text: turn.content };
      yield { type: 'finish', finishReason: 'stop', usage: turn.usage };
    },
    generate: async () => ({ content: 'unused' }),
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { JobLoop } from '../src/cil/job-loop';
import { ToolExecutor, getToolRegistration, isValidWorktreeName, parseWorktreeList, samePath } from '../src/cil/tools';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

let tmp: string;
let repo: string;

function git(args: string[], cwd: string = repo): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8' });
}

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-wt-'));
  repo = path.join(tmp, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  git(['init', '-b', 'main']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'seed.txt'), 'seed\n', 'utf-8');
  git(['add', '.']);
  git(['commit', '-m', 'seed']);
}, 60_000);

afterAll(() => {
  // Remove worktrees first so cleanup does not trip on registrations.
  try {
    for (const name of ['feat-x', 'feat-y', 'dirty-wt']) {
      try {
        execFileSync('git', ['worktree', 'remove', '--force', path.join(tmp, `repo-${name}`)], { cwd: repo });
      } catch {
        /* already removed */
      }
    }
  } catch {
    /* ignore */
  }
  fs.rmSync(tmp, { recursive: true, force: true });
});

function executor(): ToolExecutor {
  return new ToolExecutor(repo);
}

describe('worktree tools (#199)', () => {
  it('registers create/list/remove with sane permissions', () => {
    expect(getToolRegistration('worktree_create')?.permission).toBe('write');
    expect(getToolRegistration('worktree_create')?.parallelSafe).toBe(false);
    expect(getToolRegistration('worktree_list')?.permission).toBe('read');
    expect(getToolRegistration('worktree_list')?.parallelSafe).toBe(true);
    expect(getToolRegistration('worktree_remove')?.permission).toBe('write');
    expect(getToolRegistration('worktree_remove')?.parallelSafe).toBe(false);
  });

  it('parses git worktree list --porcelain output', () => {
    const porcelain = [
      'worktree /tmp/repo',
      'HEAD abc123',
      'branch refs/heads/main',
      '',
      'worktree /tmp/repo-feat-x',
      'HEAD def456',
      'branch refs/heads/feat-x',
      '',
      'worktree /tmp/repo-detached',
      'HEAD 789aaa',
      'detached',
      '',
    ].join('\n');
    expect(parseWorktreeList(porcelain)).toEqual([
      { path: '/tmp/repo', head: 'abc123', branch: 'main' },
      { path: '/tmp/repo-feat-x', head: 'def456', branch: 'feat-x' },
      { path: '/tmp/repo-detached', head: '789aaa' },
    ]);
  });

  it('validates worktree names', () => {
    expect(isValidWorktreeName('feat-x')).toBe(true);
    expect(isValidWorktreeName('a1.b_2')).toBe(true);
    expect(isValidWorktreeName('../evil')).toBe(false);
    expect(isValidWorktreeName('a/b')).toBe(false);
    expect(isValidWorktreeName('-leading-dash')).toBe(false);
    expect(isValidWorktreeName('')).toBe(false);
  });

  it('creates a worktree on a new branch at the sibling path', async () => {
    const result = await executor().execute({ id: '1', tool: 'worktree_create', args: { name: 'feat-x' } });
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    const expectedPath = path.join(tmp, 'repo-feat-x');
    expect(parsed.success).toBe(true);
    expect(parsed.branch).toBe('feat-x');
    expect(path.resolve(parsed.path)).toBe(path.resolve(expectedPath));
    // Git autocrlf may normalize line endings on checkout (Windows).
    expect(fs.readFileSync(path.join(expectedPath, 'seed.txt'), 'utf-8').replace(/\r\n/g, '\n')).toBe('seed\n');
    expect(git(['branch', '--list', 'feat-x']).trim()).toContain('feat-x');
  }, 60_000);

  it('rejects duplicate creates and invalid names', async () => {
    const dup = await executor().execute({ id: '2', tool: 'worktree_create', args: { name: 'feat-x' } });
    expect(dup.error).toContain('already exists');

    const invalid = await executor().execute({ id: '3', tool: 'worktree_create', args: { name: '../evil' } });
    expect(invalid.error).toContain('invalid');
    expect(fs.existsSync(path.join(tmp, 'evil'))).toBe(false);
  }, 60_000);

  it('worktree_create accepts a base ref', async () => {
    git(['checkout', '-b', 'toolbase']);
    fs.writeFileSync(path.join(repo, 'tb.txt'), 'tb\n', 'utf-8');
    git(['add', '.']);
    git(['commit', '-m', 'tb']);
    git(['checkout', 'main']);
    const result = await executor().execute({
      id: 'f1',
      tool: 'worktree_create',
      args: { name: 'feat-base', from: 'toolbase' },
    });
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    expect(parsed.from).toBe('toolbase');
    expect(fs.existsSync(path.join(tmp, 'repo-feat-base', 'tb.txt'))).toBe(true);
    const removed = await executor().execute({ id: 'f2', tool: 'worktree_remove', args: { name: 'feat-base' } });
    expect(removed.error).toBeUndefined();
  }, 60_000);

  it('worktree_create rejects an unknown base ref', async () => {
    const result = await executor().execute({
      id: 'f3',
      tool: 'worktree_create',
      args: { name: 'feat-nobase', from: 'ghost-ref' },
    });
    expect(result.error).toMatch(/unknown base/i);
    expect(fs.existsSync(path.join(tmp, 'repo-feat-nobase'))).toBe(false);
  }, 60_000);

  it('lists worktrees including the main one', async () => {
    const result = await executor().execute({ id: '4', tool: 'worktree_list', args: {} });
    expect(result.error).toBeUndefined();
    const parsed = JSON.parse(result.output);
    const paths = parsed.worktrees.map((w: any) => w.path);
    // Git reports real paths (/private/var on macOS, long names on Windows);
    // equivalence is by inode, not string form.
    expect(paths.some((p: string) => samePath(p, repo))).toBe(true);
    expect(parsed.worktrees.some((w: any) => w.branch === 'feat-x')).toBe(true);
  }, 60_000);

  it('refuses to remove a dirty worktree without force, removes with force', async () => {
    const created = await executor().execute({ id: '5', tool: 'worktree_create', args: { name: 'dirty-wt' } });
    expect(created.error).toBeUndefined();
    const wtPath = path.join(tmp, 'repo-dirty-wt');
    fs.writeFileSync(path.join(wtPath, 'seed.txt'), 'dirty\n', 'utf-8');

    const refused = await executor().execute({ id: '6', tool: 'worktree_remove', args: { name: 'dirty-wt' } });
    expect(refused.error).toBeDefined();
    expect(fs.existsSync(wtPath)).toBe(true);

    const forced = await executor().execute({
      id: '7',
      tool: 'worktree_remove',
      args: { name: 'dirty-wt', force: true },
    });
    expect(forced.error).toBeUndefined();
    expect(fs.existsSync(wtPath)).toBe(false);
  }, 60_000);

  it('removes a clean worktree by name and refuses the main worktree', async () => {
    const mainAttempt = await executor().execute({
      id: '8',
      tool: 'worktree_remove',
      args: { path: repo },
    });
    expect(mainAttempt.error).toBeDefined();
    expect(fs.existsSync(repo)).toBe(true);

    const removed = await executor().execute({ id: '9', tool: 'worktree_remove', args: { name: 'feat-x' } });
    expect(removed.error).toBeUndefined();
    expect(fs.existsSync(path.join(tmp, 'repo-feat-x'))).toBe(false);
  }, 60_000);
});

describe('task workdir delegation (#199)', () => {
  it('runs the subagent rooted in the worktree', async () => {
    const created = await executor().execute({ id: 'c1', tool: 'worktree_create', args: { name: 'feat-y' } });
    expect(created.error).toBeUndefined();
    const wtPath = path.join(tmp, 'repo-feat-y');

    mockState.turns = [
      {
        toolCall: { id: '1', tool: 'task', args: { prompt: 'write out.txt', workdir: wtPath } },
        usage: U,
      },
      { toolCall: { id: 'c1', tool: 'write_file', args: { path: 'out.txt', content: 'in-wt' } }, usage: U },
      { content: 'DONE: child wrote', usage: U },
      { content: 'DONE: parent', usage: U },
    ];
    const loop = new JobLoop(repo, 6, false, false, false, {}, {});
    await loop.execute('delegate into worktree');
    expect(fs.readFileSync(path.join(wtPath, 'out.txt'), 'utf-8')).toBe('in-wt');
    expect(fs.existsSync(path.join(repo, 'out.txt'))).toBe(false);
  }, 60_000);

  it('refuses a workdir that is not a registered worktree', async () => {
    const elsewhere = path.join(tmp, 'elsewhere');
    fs.mkdirSync(elsewhere, { recursive: true });
    mockState.turns = [
      { toolCall: { id: '1', tool: 'task', args: { prompt: 'write out.txt', workdir: elsewhere } }, usage: U },
      { content: 'DONE: parent', usage: U },
    ];
    const loop = new JobLoop(repo, 6, false, false, false, {}, {});
    const result = await loop.execute('delegate to a bogus workdir');
    expect(result.success).toBe(false);
    const captured = mockState.captured.map((msgs) => msgs.join('\n')).join('\n---\n');
    expect(captured).toContain('not a registered worktree');
    expect(fs.existsSync(path.join(elsewhere, 'out.txt'))).toBe(false);
  }, 60_000);
});

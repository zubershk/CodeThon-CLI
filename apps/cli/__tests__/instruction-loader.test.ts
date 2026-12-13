import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  provider: 'ollama' as string,
  model: 'llama3.2' as string,
  responses: [] as string[],
  captured: [] as Array<Array<{ role: string; content: string }>>,
}));

vi.mock('../src/utils/config', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/config')>();
  return {
    ...actual,
    getLLMConfig: () => ({
      provider: mockState.provider,
      apiKey: 'test-key',
      model: mockState.model,
      temperature: 0.3,
      maxTokens: 4000,
    }),
    validateProviderConfig: () => ({ ok: true as const }),
  };
});

function mockProvider() {
  return {
    name: 'mock',
    supportsTools: false,
    getCost: () => 0,
    countTokens: (t: string) => Math.ceil(t.length / 4),
    generate: async (req: { messages: Array<{ role: string; content: string }> }) => {
      mockState.captured.push(req.messages.map((m) => ({ role: m.role, content: m.content })));
      return { content: mockState.responses.shift() ?? 'DONE: ok' };
    },
  };
}

vi.mock('../src/llm/index', () => ({
  createProvider: () => mockProvider(),
  LLMRouter: class {},
  CostTracker: class {},
}));

vi.mock('@codethon/llm-client', () => ({
  createProvider: () => mockProvider(),
}));

vi.mock('../src/utils/web-search', () => ({
  searchWeb: async () => [],
  crawlUrl: async () => ({ text: '', url: '', title: '', links: [] }),
}));

import { JobLoop } from '../src/cil/job-loop';
import { naturalLanguageCommand } from '../src/commands/nl';
import { loadProjectInstructions } from '../src/context/instruction-loader';

const suiteCwd = process.cwd();
const tempDirs: string[] = [];

function makeDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeRepo(prefix = 'codethon-instr-repo-'): string {
  const dir = makeDir(prefix);
  fs.mkdirSync(path.join(dir, '.git'));
  return dir;
}

beforeEach(() => {
  mockState.provider = 'ollama';
  mockState.model = 'llama3.2';
  mockState.responses = [];
  mockState.captured = [];
  makeDir('codethon-instr-work-');
});

afterEach(() => {
  process.chdir(suiteCwd);
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('loadProjectInstructions (#76)', () => {
  it('loads AGENTS.md then CLAUDE.md in documented precedence inside a delimited block', () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'Always use tabs.\n', 'utf-8');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'Prefer const.\n', 'utf-8');

    const loaded = loadProjectInstructions(repo);

    expect(loaded.block).toContain('<PROJECT_INSTRUCTIONS>');
    expect(loaded.block).toContain('</PROJECT_INSTRUCTIONS>');
    expect(loaded.block).toContain('Always use tabs.');
    expect(loaded.block).toContain('Prefer const.');
    expect(loaded.block!.indexOf('## AGENTS.md')).toBeLessThan(loaded.block!.indexOf('## CLAUDE.md'));
    expect(loaded.files.map((f) => f.relativePath)).toEqual(['AGENTS.md', 'CLAUDE.md']);
    expect(loaded.sections.map((s) => s.relativePath)).toEqual(['AGENTS.md', 'CLAUDE.md']);
  });

  it('is a silent no-op when no instruction files exist', () => {
    const repo = makeRepo();
    const loaded = loadProjectInstructions(repo);
    expect(loaded.block).toBeNull();
    expect(loaded.sections).toEqual([]);
    expect(loaded.files).toEqual([]);
    expect(loaded.totalChars).toBe(0);
  });

  it('caps a 1MB instruction file with a visible truncation marker', () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'a'.repeat(1_000_000), 'utf-8');

    const loaded = loadProjectInstructions(repo);

    expect(loaded.block).not.toBeNull();
    expect(loaded.block!.length).toBeLessThan(20000);
    expect(loaded.block).toContain('[... truncated: showing');
    expect(loaded.files).toEqual([{ relativePath: 'AGENTS.md', chars: 1_000_000, truncated: true }]);
  });

  it('enforces the total budget across files in precedence order', () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'a'.repeat(80), 'utf-8');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'b'.repeat(80), 'utf-8');

    const loaded = loadProjectInstructions(repo, { maxTotalChars: 100 });

    expect(loaded.files).toEqual([
      { relativePath: 'AGENTS.md', chars: 80, truncated: false },
      { relativePath: 'CLAUDE.md', chars: 80, truncated: true },
    ]);
    expect(loaded.block).toContain('[... truncated: showing 20 of 80 chars]');
  });

  it('redacts credential-shaped content before injection', () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'Deploy key: API_KEY=canary-instr-1\nUse tabs.\n', 'utf-8');

    const loaded = loadProjectInstructions(repo);

    expect(loaded.block).toContain('Use tabs.');
    expect(loaded.block).not.toContain('canary-instr-1');
    expect(loaded.block).toContain('[REDACTED]');
  });

  it('loads nested-dir instructions only when requested', () => {
    const repo = makeRepo();
    fs.mkdirSync(path.join(repo, 'packages', 'app'), { recursive: true });
    fs.writeFileSync(path.join(repo, 'packages', 'app', 'AGENTS.md'), 'nested rule for app', 'utf-8');

    expect(loadProjectInstructions(repo).sections).toEqual([]);
    // Duplicate nested dirs resolve to the same realpaths and load once.
    const loaded = loadProjectInstructions(repo, { nestedDirs: ['packages/app', 'packages/app'] });
    expect(loaded.sections.map((s) => s.relativePath)).toEqual(['packages/app/AGENTS.md']);
    expect(loaded.block).toContain('nested rule for app');
  });

  it('loads a file once when AGENTS.md and CLAUDE.md resolve to the same target', (ctx) => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'shared guidance content', 'utf-8');
    try {
      fs.symlinkSync(path.join(repo, 'CLAUDE.md'), path.join(repo, 'AGENTS.md'), 'file');
    } catch {
      if (typeof ctx?.skip === 'function') ctx.skip();
      return;
    }

    const loaded = loadProjectInstructions(repo);
    expect(loaded.sections).toHaveLength(1);
    expect(loaded.sections[0].relativePath).toBe('AGENTS.md');
    expect(loaded.block!.match(/shared guidance content/g)).toHaveLength(1);
  });

  it('does not follow symlinks escaping the worktree', (ctx) => {
    const repo = makeRepo();
    const outside = makeDir('codethon-instr-outside-');
    const secret = path.join(outside, 'evil.md');
    fs.writeFileSync(secret, 'escaped instructions', 'utf-8');
    try {
      fs.symlinkSync(secret, path.join(repo, 'AGENTS.md'), 'file');
    } catch {
      if (typeof ctx?.skip === 'function') ctx.skip();
      return;
    }

    const loaded = loadProjectInstructions(repo);
    expect(loaded.block).toBeNull();
    expect(loaded.sections).toEqual([]);
  });
});

describe('JobLoop instruction injection (#76)', () => {
  it('injects instructions as delimited user-role DATA, redacted, never in system', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'Always add tests. API_KEY=canary-instr-2\n', 'utf-8');
    fs.writeFileSync(path.join(repo, 'CLAUDE.md'), 'Prefer const.\n', 'utf-8');
    mockState.responses = ['DONE: hello', 'DONE: hello again'];

    const loop = new JobLoop(repo, 2);
    await loop.execute('say hello');

    expect(mockState.captured.length).toBeGreaterThan(0);
    const firstCall = mockState.captured[0];
    const instrMsg = firstCall.find((m) => m.content.includes('<PROJECT_INSTRUCTIONS>'));
    expect(instrMsg).toBeDefined();
    expect(instrMsg!.role).toBe('user');
    expect(instrMsg!.content).toContain('Always add tests.');
    expect(instrMsg!.content).toContain('Prefer const.');
    expect(instrMsg!.content).not.toContain('canary-instr-2');
    const systemJoined = firstCall
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    expect(systemJoined).not.toContain('Always add tests.');
  });

  it('behaves exactly as before when the repo has no instruction files', async () => {
    const repo = makeRepo();
    mockState.responses = ['DONE: hello', 'DONE: hello again'];

    const loop = new JobLoop(repo, 2);
    await loop.execute('say hello');

    expect(mockState.captured.length).toBeGreaterThan(0);
    const joined = mockState.captured[0].map((m) => m.content).join('\n');
    expect(joined).not.toContain('<PROJECT_INSTRUCTIONS>');
  });

  it('re-asserts the pinned instructions byte-identically through compaction refresh', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'Always add tests.\n', 'utf-8');
    mockState.responses = ['DONE: hello', 'DONE: hello again'];

    const loop = new JobLoop(repo, 2) as any;
    await loop.execute('say hello');
    const pinned: string = loop.pinnedInstructions;
    expect(pinned).toContain('Always add tests.');

    // Seed a conversation WITHOUT the instruction block, then compact:
    // the refresh pass must re-assert the pinned block verbatim.
    loop.conversation = [
      { role: 'system', content: 'system prompt' },
      { role: 'user', content: '<USER_GOAL>\nGoal: keep instructions\n</USER_GOAL>' },
      ...Array.from({ length: 12 }, (_, i) => ({
        role: i % 2 === 0 ? 'assistant' : 'user',
        content: `filler ${i} ${'y'.repeat(30)}`,
      })),
    ];
    await loop.compactContext(true);

    const contents = (loop.conversation as Array<{ content: string }>).map((m) => m.content);
    expect(contents.some((c) => c.includes(pinned))).toBe(true);
  });
});

describe('nl instruction injection (#76)', () => {
  it('passes instructions as a user-role block separate from the system prompt', async () => {
    const repo = makeRepo();
    fs.writeFileSync(path.join(repo, 'AGENTS.md'), 'Tube: always cite sources.\n', 'utf-8');
    process.chdir(repo);
    try {
      const result = await naturalLanguageCommand('hello there');
      expect(result.success).toBe(true);
    } finally {
      process.chdir(suiteCwd);
    }

    expect(mockState.captured.length).toBeGreaterThan(0);
    const messages = mockState.captured[0];
    const instrMsg = messages.find((m) => m.content.includes('<PROJECT_INSTRUCTIONS>'));
    expect(instrMsg).toBeDefined();
    expect(instrMsg!.role).toBe('user');
    expect(instrMsg!.content).toContain('Tube: always cite sources.');
    const systemJoined = messages
      .filter((m) => m.role === 'system')
      .map((m) => m.content)
      .join('\n');
    expect(systemJoined).not.toContain('Tube: always cite sources.');
    expect(messages[messages.length - 1]).toMatchObject({ role: 'user', content: 'hello there' });
  });
});

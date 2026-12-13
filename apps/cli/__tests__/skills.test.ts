import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough } from 'stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type Usage = { promptTokens: number; completionTokens: number; totalTokens: number };
type Turn = {
  content?: string;
  usage?: Usage;
  toolCall?: { id: string; tool: string; args: Record<string, unknown> };
};

const mockState = vi.hoisted(() => ({
  turns: [] as Turn[],
  captured: [] as string[][],
}));

vi.mock('../src/utils/config', async (importOriginal: any) => {
  const actual = await importOriginal();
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

import { discoverSkills, parseSkillFile, resolveSkillInvocation } from '../src/skills/skills';
import { AcpServer } from '../src/acp/acp-server';

const U: Usage = { promptTokens: 3, completionTokens: 2, totalTokens: 5 };

const tempDirs: string[] = [];
let cwd = '';
let home = '';

function writeSkill(base: string, dirName: string, content: string): void {
  const dir = path.join(base, dirName);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), content, 'utf-8');
}

beforeEach(() => {
  mockState.turns = [];
  mockState.captured = [];
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-skills-'));
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-skills-home-'));
  tempDirs.push(cwd, home);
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

describe('skill discovery (#151)', () => {
  it('frontmatter name wins over directory; body capped', () => {
    const parsed = parseSkillFile('---\nname: custom-name\ndescription: Does things\n---\nBody text', 'dirname', 'src');
    expect('error' in parsed).toBe(false);
    if (!('error' in parsed)) {
      expect(parsed.name).toBe('custom-name');
      expect(parsed.body).toBe('Body text');
    }
    const big = parseSkillFile(`---\n---\n${'x'.repeat(25_000)}`, 'big', 'src');
    if (!('error' in big)) {
      expect(big.name).toBe('big');
      expect(big.body).toContain('[skill truncated');
      expect(big.body.length).toBeLessThan(20_100);
    }
  });

  it('global + nearest project wins; malformed skipped with warning', () => {
    writeSkill(path.join(home, 'skills'), 'deploy-prod', '---\ndescription: Global deploy\n---\nGlobal body.');
    writeSkill(path.join(cwd, '.codethon', 'skills'), 'deploy-prod', '---\ndescription: Far deploy\n---\nFar body.');
    writeSkill(path.join(cwd, '.codethon', 'skills'), 'broken', '---\nunterminated');
    writeSkill(path.join(cwd, '.codethon', 'skills'), 'other', 'No frontmatter body instructions.');
    const sub = path.join(cwd, 'sub');
    writeSkill(path.join(sub, '.codethon', 'skills'), 'deploy-prod', '---\ndescription: Near deploy\n---\nNear body.');

    const warnings: string[] = [];
    const skills = discoverSkills({ cwd: sub, homeDir: home, warn: (m) => warnings.push(m) });
    expect(skills.get('deploy-prod')?.description).toBe('Near deploy');
    expect(skills.get('other')?.body).toBe('No frontmatter body instructions.');
    expect(skills.has('broken')).toBe(false);
    expect(warnings.some((w) => w.includes('broken'))).toBe(true);
  });

  it('resolver prepends body and keeps the remainder; unknown names pass through', () => {
    const skills = discoverSkills({ cwd, homeDir: home });
    const inv = resolveSkillInvocation('/other do the thing', skills);
    expect(inv).toBeNull();
    writeSkill(path.join(cwd, '.codethon', 'skills'), 'helper', 'SKILL-BODY instructions.');
    const again = discoverSkills({ cwd, homeDir: home });
    const hit = resolveSkillInvocation('/helper now please', again);
    expect(hit?.skill.name).toBe('helper');
    expect(hit?.rest).toBe('now please');
    expect(hit?.text).toBe('SKILL-BODY instructions.\n\n---\nnow please');
    expect(resolveSkillInvocation('plain prompt', again)).toBeNull();
  });
});

describe('ACP skill invocation (#151)', () => {
  it('/skill rest prepends skill body and lists the skill as a command', async () => {
    writeSkill(
      path.join(cwd, '.codethon', 'skills'),
      'deploy-prod',
      '---\ndescription: Deploy to production\n---\nSKILL-MARKER: always run checks first.',
    );
    mockState.turns = [
      { toolCall: { id: '1', tool: 'write_file', args: { path: 'out.txt', content: 'hi' } }, usage: U },
      { toolCall: { id: '2', tool: 'run_command', args: { command: 'node --version' } }, usage: U },
    ];

    const input = new PassThrough();
    const output = new PassThrough();
    const server = new AcpServer({ input, output, processCwd: cwd });
    const runPromise = server.run();
    const messages: any[] = [];
    let buffer = '';
    output.setEncoding('utf-8');
    output.on('data', (chunk: string) => {
      buffer += chunk;
      let idx = buffer.indexOf('\n');
      while (idx >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          const msg = JSON.parse(line);
          messages.push(msg);
          if (msg.method === 'session/request_permission' && msg.id !== undefined) {
            input.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: 'once' } } })}\n`,
            );
          }
        }
        idx = buffer.indexOf('\n');
      }
    });
    const send = (obj: unknown) => input.write(`${JSON.stringify(obj)}\n`);
    const waitFor = async (pred: (m: any) => boolean, label: string, timeoutMs = 20_000): Promise<any> => {
      const start = Date.now();
      for (;;) {
        const found = messages.find(pred);
        if (found) return found;
        if (Date.now() - start > timeoutMs) throw new Error(`timed out waiting for ${label}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };

    try {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
      await waitFor((m) => m.id === 1, 'initialize');
      send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd } });
      const created = await waitFor((m) => m.id === 2, 'session/new');
      const sessionId = created.result.sessionId as string;
      const commandsUpdate = await waitFor(
        (m) => m.params?.update?.sessionUpdate === 'available_commands_update',
        'available_commands_update',
      );
      expect(commandsUpdate.params.update.availableCommands.map((c: any) => c.name)).toContain('deploy-prod');

      send({
        jsonrpc: '2.0',
        id: 3,
        method: 'session/prompt',
        params: {
          sessionId,
          prompt: [{ type: 'text', text: '/deploy-prod build the thing and create out.txt' }],
        },
      });
      const res = await waitFor((m) => m.id === 3, 'prompt response');
      expect(res.result.stopReason).toBe('end_turn');
      const allCaptured = mockState.captured.map((c) => c.join('\n')).join('\n---\n');
      expect(allCaptured).toContain('SKILL-MARKER');
      expect(fs.readFileSync(path.join(cwd, 'out.txt'), 'utf-8')).toBe('hi');
    } finally {
      input.end();
      await Promise.race([runPromise, new Promise((r) => setTimeout(r, 3000))]);
    }
  }, 60_000);
});

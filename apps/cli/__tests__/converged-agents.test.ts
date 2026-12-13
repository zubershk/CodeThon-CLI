import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  content: '# Roadmap\nOverview text here',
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

vi.mock('@codethon/llm-client', () => ({
  createProvider: () => ({
    name: 'openai',
    generate: async () => ({ content: mockState.content }),
    stream: async function* () {
      yield mockState.content;
    },
  }),
}));

import { PMAgent } from '../src/agents/pm-agent';
import { ArchitectAgent } from '../src/agents/architect-agent';
import { StateManager } from '../src/cil/state-manager';
import { BuildEngine } from '../src/cil/build-engine';

let tmp: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-converged-'));
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

const fakeAnalysis = {
  name: 'fixture',
  techStack: [],
  structure: [],
  missingFiles: [],
  entryPoints: [],
} as any;

describe('persona agent persistence via onComplete', () => {
  it('PMAgent persists roadmap on runStream (plan/roadmap command path)', async () => {
    new StateManager().initProject('Converge PM', 'Next.js', '48h', 'beginner');
    const agent = new PMAgent();
    const tokens: string[] = [];
    await agent.runStream('roadmap', (token) => tokens.push(token), 'build a thing');

    const project = new StateManager().getProject();
    expect(project?.roadmap).toBeTruthy();
    expect(project?.roadmap?.overview).toBeTruthy();
    expect(project?.roadmap?.generatedAt).toBeTruthy();
  });

  it('ArchitectAgent persists architecture on run()', async () => {
    new StateManager().initProject('Converge Arch', 'Next.js', '48h', 'beginner');
    mockState.content = '# Architecture\n## Backend\nAPI structure here';
    const agent = new ArchitectAgent();
    await agent.run('architect', 'design it');

    const project = new StateManager().getProject();
    expect(project?.architecture?.backendStructure).toContain('API structure here');
  });
});

describe('BuildEngine structured plans', () => {
  it('uses generateObject and returns the validated plan', async () => {
    const engine = new BuildEngine(tmp) as any;
    const plan = {
      goal: 'add thing',
      steps: [{ type: 'create', file: 'a.txt', description: 'create a', code: 'hello' }],
    };
    engine.provider = {
      generateObject: async () => ({ object: plan, text: '', usage: undefined }),
      generate: async () => {
        throw new Error('generate must not be called when structured output is available');
      },
    };

    const result = await engine.generatePlan('add thing', fakeAnalysis);
    expect(result).toEqual(plan);
  });

  it('fails loudly instead of fabricating a dummy README plan', async () => {
    const engine = new BuildEngine(tmp) as any;
    engine.provider = {
      generateObject: async () => {
        throw new Error('provider exploded');
      },
      generate: async () => ({ content: 'also unused' }),
    };

    await expect(engine.generatePlan('add thing', fakeAnalysis)).rejects.toThrow(/Build plan generation failed/);
  });

  it('falls back to JSON parsing when generateObject is unavailable, and validates shape', async () => {
    const engine = new BuildEngine(tmp) as any;
    engine.provider = {
      generate: async () => ({ content: '{"goal":"g","steps":[]}' }),
    };
    const result = await engine.generatePlan('g', fakeAnalysis);
    expect(result).toEqual({ goal: 'g', steps: [] });

    engine.provider = {
      generate: async () => ({ content: '{"nope":true}' }),
    };
    await expect(engine.generatePlan('g', fakeAnalysis)).rejects.toThrow(/Build plan generation failed/);
  });
});

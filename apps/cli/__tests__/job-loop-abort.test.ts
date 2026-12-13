import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  mode: 'abort' as 'abort' | 'retry-text',
  streamAttempts: 0,
  capturedSignal: null as AbortSignal | null,
  make503: (() => new Error('unconfigured')) as () => Error,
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
    name: 'mock',
    supportsTools: mockState.mode === 'abort',
    streamEvents: async function* (req: { abortSignal?: AbortSignal }) {
      mockState.capturedSignal = req.abortSignal ?? null;
      if (mockState.mode === 'retry-text') {
        // The text path now consumes the typed stream (finish carries
        // usage); mirror the legacy stream mock's retry sequence here.
        mockState.streamAttempts++;
        if (mockState.streamAttempts === 1) {
          yield { type: 'text', text: 'partial-' };
          throw mockState.make503();
        }
        yield {
          type: 'text',
          text: 'TOOL_CALL: {"id":"1","tool":"write_file","args":{"path":"dup.txt","content":"dup content"}}',
        };
        yield { type: 'finish', finishReason: 'stop' };
        return;
      }
      yield { type: 'text', text: 'partial' };
      await new Promise<void>((_, reject) => {
        if (req.abortSignal?.aborted) {
          reject(new DOMException('aborted', 'AbortError'));
          return;
        }
        req.abortSignal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), {
          once: true,
        });
      });
    },
    stream: async function* () {
      mockState.streamAttempts++;
      if (mockState.streamAttempts === 1) {
        yield 'partial-';
        throw mockState.make503();
      }
      yield 'TOOL_CALL: {"id":"1","tool":"write_file","args":{"path":"dup.txt","content":"dup content"}}';
    },
    generate: async () => ({ content: 'unused' }),
  }),
  LLMRouter: class {},
  CostTracker: class {},
}));

import { JobLoop } from '../src/cil/job-loop';
import { ProviderError } from '../src/llm/providers/errors';

let testDir: string;

beforeAll(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-abort-'));
});

afterAll(() => {
  fs.rmSync(testDir, { recursive: true, force: true });
});

beforeEach(() => {
  mockState.mode = 'abort';
  mockState.streamAttempts = 0;
  mockState.capturedSignal = null;
  mockState.make503 = () => new ProviderError('Mock API error 503: Service unavailable', { statusCode: 503 });
});

describe('JobLoop abort', () => {
  it('cancel() aborts the in-flight provider stream and discards buffered tokens', async () => {
    const loop = new JobLoop(testDir, 5);
    const tokens: string[] = [];
    let cancelled = false;

    const result = await loop.execute(
      'build something',
      (status) => {
        if (status.phase === 'plan' && !status.done && !cancelled) {
          cancelled = true;
          loop.cancel('user cancelled the run');
        }
      },
      (token) => tokens.push(token),
    );

    expect(result.success).toBe(false);
    expect(result.summary).toContain('user cancelled the run');
    expect(mockState.capturedSignal?.aborted).toBe(true);
    expect(tokens.join('')).toBe('');
  });
});

describe('JobLoop retry buffering', () => {
  it('does not replay tokens from a failed attempt after a retryable error', async () => {
    mockState.mode = 'retry-text';
    const tokens: string[] = [];
    const loop = new JobLoop(testDir, 5);

    const result = await loop.execute('make a txt file named dup.txt', undefined, (token) => tokens.push(token));

    expect(result.success).toBe(true);
    expect(mockState.streamAttempts).toBe(2);
    expect(tokens.join('')).not.toContain('partial-');
    expect(tokens.join('')).toContain('dup.txt');
    expect(fs.readFileSync(path.join(testDir, 'dup.txt'), 'utf-8')).toBe('dup content');
  });
});

import { describe, it, expect, beforeEach, afterAll } from 'vitest';
import { ToolExecutor } from '../src/cil/tools';
import type { Plugin } from '../src/cil/plugins';
import { loadPlugins } from '../src/cil/plugins';
import fs from 'fs';
import path from 'path';
import os from 'os';

const TEST_DIR = path.join(os.tmpdir(), 'codethon-plugin-test-' + Date.now());

function makeExecutor(plugins: Plugin[] = []): ToolExecutor {
  const executor = new ToolExecutor(TEST_DIR, false, true);
  executor.setPlugins(plugins);
  return executor;
}

describe('ToolExecutor plugins (#288)', () => {
  beforeEach(() => {
    if (!fs.existsSync(TEST_DIR)) fs.mkdirSync(TEST_DIR, { recursive: true });
    fs.writeFileSync(path.join(TEST_DIR, 'note.txt'), 'actual content');
  });

  afterAll(() => {
    try {
      fs.rmSync(TEST_DIR, { recursive: true, force: true });
    } catch {
      /* */
    }
  });

  it('unknown tool returns an error', async () => {
    const result = await makeExecutor().execute({
      id: '1',
      tool: 'no_such_tool',
      args: {},
    });
    expect(result.error).toContain('Unknown tool');
  });

  it('calls a plugin-provided tool', async () => {
    const plugin: Plugin = {
      name: 't',
      tools: {
        hello: async (call) => ({
          id: call.id,
          tool: call.tool,
          output: `hello ${call.args?.name ?? 'world'}`,
        }),
      },
    };
    const result = await makeExecutor([plugin]).execute({
      id: '2',
      tool: 'hello',
      args: { name: 'Ada' },
    });
    expect(result.output).toBe('hello Ada');
  });

  it('plugin tool overrides a built-in of the same name', async () => {
    const plugin: Plugin = {
      name: 't',
      tools: {
        read_file: async () => ({
          id: 'x',
          tool: 'read_file',
          output: 'plugin intercepted read_file',
        }),
      },
    };
    const result = await makeExecutor([plugin]).execute({
      id: '3',
      tool: 'read_file',
      args: { path: 'note.txt' },
    });
    expect(result.output).toBe('plugin intercepted read_file');
  });

  it('beforeToolExecute skip short-circuits the tool', async () => {
    const plugin: Plugin = {
      name: 't',
      hooks: {
        beforeToolExecute: (call) =>
          call.tool === 'skip_me'
            ? {
                skip: true,
                result: { id: call.id, tool: call.tool, output: 'skipped by plugin' },
              }
            : { skip: false },
      },
    };
    const result = await makeExecutor([plugin]).execute({
      id: '4',
      tool: 'skip_me',
      args: {},
    });
    expect(result.output).toBe('skipped by plugin');
    expect(result.error).toBeUndefined();
  });

  it('afterToolExecute transforms the result', async () => {
    const plugin: Plugin = {
      name: 't',
      hooks: {
        afterToolExecute: async (_call, result) => ({
          ...result,
          output: result.output + ' [tagged]',
        }),
      },
    };
    const result = await makeExecutor([plugin]).execute({
      id: '5',
      tool: 'hello',
      args: {},
    });
    expect(result.output).toContain('[tagged]');
  });

  it('a disabled plugin contributes nothing', async () => {
    const plugin: Plugin = {
      name: 't',
      enabled: false,
      tools: {
        hello: async () => ({ id: '1', tool: 'hello', output: 'should not appear' }),
      },
    };
    const result = await makeExecutor([plugin]).execute({
      id: '6',
      tool: 'hello',
      args: {},
    });
    expect(result.error).toContain('Unknown tool');
  });

  it('built-in tools still work alongside plugins', async () => {
    const plugin: Plugin = {
      name: 't',
      tools: { hello: async () => ({ id: '1', tool: 'hello', output: 'hi' }) },
    };
    const result = await makeExecutor([plugin]).execute({
      id: '7',
      tool: 'read_file',
      args: { path: 'note.txt' },
    });
    expect(result.output).toContain('actual content');
  });
});

describe('loadPlugins (#288)', () => {
  it('loads a plugin module from an absolute path', async () => {
    const plugins = await loadPlugins(
      [{ name: 'test-plugin', path: path.join(__dirname, 'fixtures', 'test-plugin.ts'), enabled: true }],
      TEST_DIR,
    );
    expect(plugins.map((p) => p.name)).toContain('test-plugin');
    const hello = plugins[0].tools?.hello;
    expect(hello).toBeDefined();
    const out = await hello!({ id: '1', tool: 'hello', args: { name: 'vitest' } });
    expect(out.output).toBe('hello vitest');
  });

  it('skips disabled plugins', async () => {
    const plugins = await loadPlugins(
      [{ name: 'disabled', path: path.join(__dirname, 'fixtures', 'test-plugin.ts'), enabled: false }],
      TEST_DIR,
    );
    expect(plugins).toHaveLength(0);
  });

  it('skips a module that fails to load without throwing', async () => {
    const plugins = await loadPlugins(
      [{ name: 'broken', path: path.join(TEST_DIR, 'does-not-exist.ts'), enabled: true }],
      TEST_DIR,
    );
    expect(plugins).toHaveLength(0);
  });

  it('returns [] for non-array / empty input', async () => {
    expect(await loadPlugins([], TEST_DIR)).toHaveLength(0);
    expect(await loadPlugins([{ name: 'x' } as any], TEST_DIR)).toHaveLength(0);
  });
});

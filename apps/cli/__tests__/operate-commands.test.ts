import { describe, expect, it, vi } from 'vitest';
import { Command } from 'commander';
import { registerOperateCommands } from '../src/cli/operate-commands';

const runHandler = vi.hoisted(() => vi.fn());
const mcpCommand = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true, message: 'mcp ok' }));
const worktreeCommand = vi.hoisted(() => vi.fn().mockResolvedValue({ success: true, message: 'wt ok' }));
const completionCommand = vi.hoisted(() => vi.fn().mockReturnValue({ success: true, message: '# completion' }));
const serveCommand = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock('../src/server', () => ({
  serveCommand,
}));

type Thunk = () => Promise<unknown>;

describe('registerOperateCommands', () => {
  // Each subcommand's .action only invokes runHandler(innerThunk) when the
  // command is dispatched, so parse each subcommand to capture its inner thunk.
  async function captureThunk(subCommand: string, ...argv: string[]): Promise<Thunk> {
    const program = new Command();
    registerOperateCommands(program, {
      runHandler,
      mcpCommand,
      worktreeCommand,
      completionCommand,
    });
    await program.parseAsync([subCommand, ...argv], { from: 'user' });
    return runHandler.mock.calls.at(-1)?.[0] as Thunk;
  }

  it('serve parses the port, falls back to 4096, and lazy-starts the server', async () => {
    const serveThunk = await captureThunk('serve', '--port', '4099');
    const result = await serveThunk();
    expect(serveCommand).toHaveBeenCalledWith(4099);
    expect(result).toEqual({ success: true, message: 'server stopped' });

    serveCommand.mockClear();
    const fallbackThunk = await captureThunk('serve', '--port', 'not-a-number');
    await fallbackThunk();
    expect(serveCommand).toHaveBeenCalledWith(4096);
  });

  it('mcp builds add options from commandAndArgs + opts', async () => {
    const mcpThunk = await captureThunk(
      'mcp',
      'add',
      'myserver',
      '--env',
      'A=B',
      '--permission',
      'allow',
      'node',
      'srv.js',
    );
    const result = await mcpThunk();
    expect(mcpCommand).toHaveBeenCalledWith('add', 'myserver', {
      add: { command: 'node', args: ['srv.js'], envPairs: ['A=B'], permission: 'allow' },
    });
    expect(result).toEqual({ success: true, message: 'mcp ok' });

    const listThunk = await captureThunk('mcp', 'list');
    await listThunk();
    expect(mcpCommand).toHaveBeenCalledWith('list', undefined, { add: undefined });
  });

  it('worktree forwards action, name and options', async () => {
    const worktreeThunk = await captureThunk('worktree', 'create', 'wtname', '--force', '--from', 'main');
    const result = await worktreeThunk();
    expect(worktreeCommand).toHaveBeenCalledWith('create', 'wtname', { force: true, from: 'main' });
    expect(result).toEqual({ success: true, message: 'wt ok' });
  });

  it('completion forwards the shell and returns the script as the message', async () => {
    const completionThunk = await captureThunk('completion', 'bash');
    const result = await completionThunk();
    expect(completionCommand).toHaveBeenCalledWith('bash');
    expect(result).toEqual({ success: true, message: '# completion' });
  });
});

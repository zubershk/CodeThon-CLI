import { describe, expect, it } from 'vitest';
import { hasPrintFlag, parseOutputFlag, withHumanOutputToStderr } from '../src/utils/output-mode';

describe('parseOutputFlag', () => {
  it('defaults to text with no flag', () => {
    expect(parseOutputFlag([])).toEqual({ mode: 'text' });
    expect(parseOutputFlag(['status'])).toEqual({ mode: 'text' });
  });

  it('reads --output/-o before the command', () => {
    expect(parseOutputFlag(['-o', 'json', 'status']).mode).toBe('json');
    expect(parseOutputFlag(['--output', 'json', 'status']).mode).toBe('json');
    expect(parseOutputFlag(['--output=json', 'status']).mode).toBe('json');
    expect(parseOutputFlag(['-ojson', 'status']).mode).toBe('json');
  });

  it('reads the flag after the subcommand (commander global option position)', () => {
    expect(parseOutputFlag(['status', '-o', 'json']).mode).toBe('json');
    expect(parseOutputFlag(['doctor', '--output=json']).mode).toBe('json');
  });

  it('reports invalid values instead of silently treating them as text', () => {
    const parsed = parseOutputFlag(['status', '-o', 'yaml']);
    expect(parsed.mode).toBe('text');
    expect(parsed.invalidValue).toBe('yaml');
  });

  it('stops scanning at the run command (flags belong to the wrapped command)', () => {
    expect(parseOutputFlag(['run', 'ls', '-o']).mode).toBe('text');
    expect(parseOutputFlag(['-o', 'json', 'run', 'ls']).mode).toBe('json');
  });

  it('stops scanning at --', () => {
    expect(parseOutputFlag(['status', '--', '-o', 'json']).mode).toBe('text');
  });
});

describe('hasPrintFlag (#106)', () => {
  it('detects -p/--print before and after the subcommand', () => {
    expect(hasPrintFlag(['--print', 'execute', 'x'])).toBe(true);
    expect(hasPrintFlag(['execute', '--print', 'x'])).toBe(true);
    expect(hasPrintFlag(['-p', 'execute', 'x'])).toBe(true);
    expect(hasPrintFlag(['execute', 'x'])).toBe(false);
    expect(hasPrintFlag([])).toBe(false);
  });

  it('ignores -p belonging to a wrapped run command or after --', () => {
    expect(hasPrintFlag(['run', 'ls', '-p'])).toBe(false);
    expect(hasPrintFlag(['execute', '--', '--print'])).toBe(false);
  });
});

describe('withHumanOutputToStderr', () => {
  it('redirects stdout writes to stderr during fn and restores afterwards', async () => {
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const originalStdoutWrite = process.stdout.write.bind(process.stdout);
    const originalStderrWrite = process.stderr.write.bind(process.stderr);
    (process.stdout as any).write = (chunk: any, ...rest: any[]) => {
      stdoutChunks.push(String(chunk));
      const cb = rest.find((a: any) => typeof a === 'function');
      if (cb) cb();
      return true;
    };
    (process.stderr as any).write = (chunk: any, ...rest: any[]) => {
      stderrChunks.push(String(chunk));
      const cb = rest.find((a: any) => typeof a === 'function');
      if (cb) cb();
      return true;
    };
    try {
      const result = await withHumanOutputToStderr(async () => {
        console.log('human line');
        process.stdout.write('direct write\n');
        return 42;
      });
      expect(result).toBe(42);
      expect(stdoutChunks.join('')).toBe('');
      expect(stderrChunks.join('')).toContain('human line');
      expect(stderrChunks.join('')).toContain('direct write');
      // Helper restored stdout.write to the collector installed above.
      process.stdout.write('real stdout again\n');
      expect(stdoutChunks.join('')).toContain('real stdout again');
    } finally {
      (process.stdout as any).write = originalStdoutWrite;
      (process.stderr as any).write = originalStderrWrite;
    }
  });

  it('restores stdout even when fn throws', async () => {
    const before = process.stdout.write;
    await expect(
      withHumanOutputToStderr(async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(process.stdout.write).toBe(before);
  });
});

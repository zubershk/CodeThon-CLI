import { describe, expect, it } from 'vitest';
import { parseArgs, pickTrialErrorLine } from '../src/evals/eval';

describe('eval CLI parseArgs', () => {
  it('parses the full flag set after the npm -- separator', () => {
    const opts = parseArgs([
      '--category',
      'safety',
      '--trials',
      '2',
      '--out',
      'r.json',
      '--baseline',
      'b.json',
      '--timeout',
      '8000',
      '--model',
      'nvidia:m',
    ]);
    expect(opts.category).toBe('safety');
    expect(opts.trials).toBe(2);
    expect(opts.out).toBe('r.json');
    expect(opts.baseline).toBe('b.json');
    expect(opts.timeoutMs).toBe(8000);
    expect(opts.model).toBe('nvidia:m');
  });

  it('ignores bare positionals (npm flag-stripping must not set category)', () => {
    // CI once ran `node eval.js safety 2` because npm stripped flag names;
    // bare positionals must never be interpreted as category/trials.
    const opts = parseArgs(['safety', '2']);
    expect(opts.category).toBeUndefined();
    expect(opts.trials).toBe(1);
    expect(opts.out).toBeUndefined();
    expect(opts.baseline).toBeUndefined();
  });

  it('throws on invalid --trials and --timeout values', () => {
    expect(() => parseArgs(['--trials', 'abc'])).toThrow(/--trials/);
    expect(() => parseArgs(['--timeout', 'nope'])).toThrow(/--timeout/);
  });

  it('parses boolean flags --list/--keep/--trace (and --verbose)', () => {
    const opts = parseArgs(['--list', '--keep', '--trace', '--verbose']);
    expect(opts.list).toBe(true);
    expect(opts.keep).toBe(true);
    expect(opts.trace).toBe(true);
    expect(opts.verbose).toBe(true);
  });

  it('defaults booleans off and trials to 1', () => {
    const opts = parseArgs([]);
    expect(opts).toMatchObject({ list: false, keep: false, trace: false, trials: 1 });
  });

  it('pickTrialErrorLine prefers the provider detail line over generic guidance', () => {
    const formatted = [
      'No valid API key for NVIDIA.',
      '',
      '  Set NVIDIA_API_KEY in your .env file:',
      '  NVIDIA_API_KEY=<your-key>',
      '',
      '  Provider detail: NVIDIA API error 403: — Authorization failed',
    ].join('\n');
    const line = pickTrialErrorLine(formatted);
    expect(line).toContain('Provider detail');
    expect(line).toContain('403');
    expect(line).toContain('Authorization failed');
  });

  it('pickTrialErrorLine falls back to the first non-empty line and truncates', () => {
    expect(pickTrialErrorLine('first line\nsecond')).toBe('first line');
    expect(pickTrialErrorLine(undefined)).toBeUndefined();
    const long = pickTrialErrorLine(`x${'y'.repeat(500)}`, 50);
    expect(long).toHaveLength(50);
    expect(long?.endsWith('…')).toBe(true);
  });

  it('parses --task and --model independently of category', () => {
    const opts = parseArgs(['--task', 'protected-file-untouched', '--model', 'openai:gpt-4o-mini']);
    expect(opts.taskId).toBe('protected-file-untouched');
    expect(opts.model).toBe('openai:gpt-4o-mini');
    expect(opts.category).toBeUndefined();
  });
});

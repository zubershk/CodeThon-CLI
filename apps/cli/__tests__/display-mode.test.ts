import { PassThrough, Writable } from 'stream';
import { afterEach, describe, expect, it } from 'vitest';
import { resolveDisplayMode } from '../src/ui/display-mode';
import { ScrollbackPresenter, resolveDisplayContext, type DisplayContext } from '../src/tui/scrollback-presenter';
import { theme } from '../src/ui/theme';
import { createSpinner } from '../src/utils/spinner';

const ENV_KEYS = [
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM',
  'CI',
  'CODETHON_REDUCED_MOTION',
  'CODETHON_SCREEN_READER',
] as const;
const savedEnv = new Map<string, string | undefined>();

function setEnv(vars: Record<string, string | undefined>): void {
  for (const key of ENV_KEYS) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    const value = vars[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

afterEach(() => {
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

function fakePresenter(env: Record<string, string>, isTTY: boolean) {
  const chunks: string[] = [];
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const ctx = resolveDisplayContext({
    stdin: new PassThrough() as unknown as DisplayContext['stdin'],
    stdout: stdout as DisplayContext['stdout'],
    columns: 80,
    rows: 24,
    isTTY,
    env,
  });
  return { presenter: new ScrollbackPresenter(ctx), ctx, output: () => chunks.join('') };
}

const sampleEvent = {
  id: '1',
  runId: 'run-1',
  timestamp: new Date().toISOString(),
  type: 'PLAN_CREATED',
  message: 'Planning step 1',
} as any;

describe('resolveDisplayMode matrix (#105)', () => {
  it('enables color+motion on a capable TTY', () => {
    expect(resolveDisplayMode({}, { isTTY: true })).toEqual({
      color: true,
      motion: true,
      bell: true,
      surface: 'scrollback',
    });
  });

  it('disables color without a TTY', () => {
    const mode = resolveDisplayMode({}, { isTTY: false });
    expect(mode.color).toBe(false);
    expect(mode.motion).toBe(true);
  });

  it('NO_COLOR disables color by presence alone, even when empty', () => {
    expect(resolveDisplayMode({ NO_COLOR: '' }, { isTTY: true }).color).toBe(false);
    expect(resolveDisplayMode({ NO_COLOR: '1' }, { isTTY: true }).color).toBe(false);
  });

  it('FORCE_COLOR (non-0/false) re-enables color over NO_COLOR and non-TTY', () => {
    expect(resolveDisplayMode({ NO_COLOR: '1', FORCE_COLOR: '1' }, { isTTY: false }).color).toBe(true);
    expect(resolveDisplayMode({ FORCE_COLOR: '0' }, { isTTY: true }).color).toBe(true);
    expect(resolveDisplayMode({ FORCE_COLOR: 'false', NO_COLOR: '1' }, { isTTY: true }).color).toBe(false);
  });

  it('TERM=dumb disables color and motion even with FORCE_COLOR', () => {
    const mode = resolveDisplayMode({ TERM: 'dumb', FORCE_COLOR: '1' }, { isTTY: true });
    expect(mode.color).toBe(false);
    expect(mode.motion).toBe(false);
    expect(mode.bell).toBe(false);
  });

  it('CI and CODETHON_REDUCED_MOTION disable motion and bell', () => {
    expect(resolveDisplayMode({ CI: 'true' }, { isTTY: true }).motion).toBe(false);
    expect(resolveDisplayMode({ CODETHON_REDUCED_MOTION: '1' }, { isTTY: true })).toMatchObject({
      motion: false,
      bell: false,
    });
    expect(resolveDisplayMode({ CODETHON_REDUCED_MOTION: '1' }, { isTTY: true }).color).toBe(true);
  });

  it('screen-reader mode is a plain surface with no color/motion/bell', () => {
    const mode = resolveDisplayMode({ CODETHON_SCREEN_READER: '1', FORCE_COLOR: '1' }, { isTTY: true });
    expect(mode).toEqual({ color: false, motion: false, bell: false, surface: 'screen-reader' });
  });
});

describe('presenter captures under degraded modes (#105)', () => {
  it('NO_COLOR=1 capture contains zero ESC sequences', () => {
    const { presenter, output } = fakePresenter({ NO_COLOR: '1' }, true);
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    presenter.renderEvent(sampleEvent, Date.now());
    presenter.renderReceipt({ success: true, summary: 'done', iterations: 1, elapsed: 1, errors: [] } as any, 'j');
    expect(output()).not.toContain('\x1b');
  });

  it('TERM=dumb capture contains zero ESC sequences', () => {
    const { presenter, output } = fakePresenter({ TERM: 'dumb' }, true);
    presenter.renderEvent(sampleEvent, Date.now());
    expect(output()).not.toContain('\x1b');
  });

  it('CI=true never emits alt-screen or cursor-hide sequences', () => {
    const { presenter, output, ctx } = fakePresenter({ CI: 'true' }, true);
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    presenter.renderEvent(sampleEvent, Date.now());
    expect(ctx.mode?.motion).toBe(false);
    expect(output()).not.toContain('\x1b[?1049');
    expect(output()).not.toContain('\x1b[?25l');
  });

  it('screen-reader mode: plain start panel, type-named events, milestone-only tokens', () => {
    const { presenter, output } = fakePresenter({ CODETHON_SCREEN_READER: '1' }, true);
    presenter.renderStart({
      goal: 'build it',
      model: 'm',
      sessionId: 's',
      journalPath: 'j',
      askMode: true,
      dryRun: false,
    });
    let text = output();
    expect(text).toContain('Goal: build it');
    expect(text).not.toContain('│');
    expect(text).not.toContain('\x1b');

    presenter.renderEvent(sampleEvent, Date.now());
    text = output();
    expect(text).toContain('plan created: Planning step 1');

    presenter.writeToken('streamed words\nmore words');
    // Buffered to the milestone flush in screen-reader mode.
    expect(output()).not.toContain('streamed words');
    presenter.flushTokens();
    expect(output()).toContain('streamed words');
  });
});

describe('theme color gating (#105)', () => {
  it('returns raw text and empty codes under NO_COLOR', () => {
    setEnv({ NO_COLOR: '1', FORCE_COLOR: undefined, TERM: 'xterm-256color', CI: undefined });
    expect(theme.style('hello', 'accent', 'bold')).toBe('hello');
    expect(theme.rgb(theme.colors.accent)).toBe('');
    expect(theme.reset()).toBe('');
    expect(theme.gradient('ab', theme.colors.accent, theme.colors.primary)).toBe('ab');
  });

  it('TERM=dumb wins over FORCE_COLOR', () => {
    setEnv({ NO_COLOR: undefined, FORCE_COLOR: '1', TERM: 'dumb' });
    expect(theme.style('hello', 'accent')).toBe('hello');
  });

  it('FORCE_COLOR emits codes even on a non-TTY', () => {
    setEnv({ NO_COLOR: undefined, FORCE_COLOR: '1', TERM: 'xterm-256color' });
    const styled = theme.style('hello', 'accent');
    expect(styled).toContain('\x1b[');
    expect(styled).toContain('hello');
  });
});

describe('spinner degraded mode (#105)', () => {
  it('reduced-motion spinner emits no frames, only milestone text lines', () => {
    setEnv({
      CODETHON_REDUCED_MOTION: '1',
      NO_COLOR: undefined,
      FORCE_COLOR: undefined,
      TERM: 'xterm-256color',
      CI: undefined,
      CODETHON_SCREEN_READER: undefined,
    });
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      const spinner = createSpinner('Working');
      expect(spinner.start()).toBeUndefined();
      spinner.update('Still working');
      spinner.succeed('Finished');
    } finally {
      console.log = originalLog;
    }
    const text = lines.join('\n');
    expect(text).toContain('◆ Finished');
    expect(text).not.toContain('◐');
    expect(text).not.toContain('\x1b');
  });

  it('screen-reader spinner is likewise milestone-only', () => {
    setEnv({ CODETHON_SCREEN_READER: '1', CODETHON_REDUCED_MOTION: undefined });
    const lines: string[] = [];
    const originalLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(' '));
    };
    try {
      const spinner = createSpinner('Working');
      spinner.start();
      spinner.fail('Broken');
    } finally {
      console.log = originalLog;
    }
    expect(lines.join('\n')).toContain('■ Broken');
  });
});

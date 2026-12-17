import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FullscreenPrototypePresenter,
  isFullscreenPrototypeEnabled,
  renderFullscreenLines,
  createFullscreenFrameState,
} from '../src/tui/fullscreen-prototype';
import { resolveDisplayMode } from '../src/ui/display-mode';
import { stripAnsi } from '../src/ui/terminal-text';
import { FakeTerminal } from './helpers/fake-terminal';
import type { DisplayContext } from '../src/tui/scrollback-presenter';

/**
 * Fullscreen prototype spike tests (#171): exercised through the
 * fake-terminal harness (stream-injected DisplayContext). These are
 * spike-evidence tests for ADR 0004, not production-renderer tests —
 * the scrollback presenter remains the shipped renderer.
 */

const ENV_KEYS = ['NO_COLOR', 'FORCE_COLOR', 'TERM', 'CI'] as const;
const savedEnv = new Map<string, string | undefined>();

function setProcessEnv(vars: Record<string, string | undefined>): void {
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
  vi.restoreAllMocks();
});

const sampleEvent = {
  id: '1',
  runId: 'run-1',
  timestamp: new Date().toISOString(),
  type: 'PLAN_CREATED',
  message: 'Planning step 1',
} as any;

function makePresenter(env: Record<string, string>, cols = 80, rows = 24) {
  const term = new FakeTerminal({ columns: cols, rows, isTTY: true, env });
  const ctx: DisplayContext = term.displayContext({ env });
  const presenter = new FullscreenPrototypePresenter(ctx);
  return { term, ctx, presenter };
}

function plainLines(text: string): string[] {
  return stripAnsi(text)
    .split(/\r?\n/)
    .map((l: string) => l.trimEnd());
}

describe('fullscreen prototype frame (#171 spike)', () => {
  it('renders header + event log in alt-screen at 80x24', () => {
    setProcessEnv({ FORCE_COLOR: '1', NO_COLOR: undefined, TERM: 'xterm-256color' });
    const { term, presenter } = makePresenter({ FORCE_COLOR: '1' });
    presenter.renderStart({
      goal: 'build the thing',
      model: 'm1',
      sessionId: 's',
      journalPath: 'j',
      askMode: false,
      dryRun: false,
    });
    presenter.renderEvent(sampleEvent, Date.now());
    const out = term.output();
    expect(out.split('\x1b[?1049h').length - 1).toBe(1);
    expect(out).toContain('build the thing');
    expect(out).toContain('Planning step 1');
    const frameLines = plainLines(out).filter((l) => l.length > 0);
    expect(Math.max(...frameLines.map((l) => l.trim().length))).toBeLessThanOrEqual(80);
    presenter.dispose();
  });

  it('resize reflows the frame to the new size', () => {
    setProcessEnv({ FORCE_COLOR: '1', NO_COLOR: undefined, TERM: 'xterm-256color' });
    const { term, ctx, presenter } = makePresenter({ FORCE_COLOR: '1' }, 80, 24);
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    term.clear();
    ctx.columns = 40;
    ctx.rows = 10;
    presenter.renderEvent(sampleEvent, Date.now());
    const lines = plainLines(term.output()).filter((l) => l.trim().length > 0);
    const lastFrame = lines.slice(-10);
    const maxLen = lastFrame.length ? Math.max(...lastFrame.map((l) => l.trim().length)) : 0;
    expect(maxLen).toBeLessThanOrEqual(40);
    presenter.dispose();
  });

  it('resize reflows to a wide terminal at 120x40', () => {
    setProcessEnv({ FORCE_COLOR: '1', NO_COLOR: undefined, TERM: 'xterm-256color' });
    const { term, ctx, presenter } = makePresenter({ FORCE_COLOR: '1' }, 40, 10);
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    term.clear();
    ctx.columns = 120;
    ctx.rows = 40;
    presenter.renderEvent(sampleEvent, Date.now());
    const lines = plainLines(term.output()).filter((l) => l.trim().length > 0);
    const maxLen = lines.length ? Math.max(...lines.map((l) => l.trim().length)) : 0;
    expect(maxLen).toBeLessThanOrEqual(120);
    presenter.dispose();
  });

  it('approval prompt and steering render into the frame', () => {
    setProcessEnv({ FORCE_COLOR: '1', NO_COLOR: undefined, TERM: 'xterm-256color' });
    const { term, presenter } = makePresenter({ FORCE_COLOR: '1' });
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: true, dryRun: false });
    presenter.renderApprovalRequest({
      id: 'a1',
      tool: 'write_file',
      permission: 'write',
      risk: 'high',
      description: 'Write out.txt',
      targetPath: 'out.txt',
    } as any);
    presenter.renderSteeringQueued('focus on tests');
    const out = term.output();
    expect(out).toContain('Approval needed — write_file (high)');
    expect(out).toContain('out.txt');
    expect(out).toContain('steering queued: 1');
    presenter.dispose();
  });

  it('tokens buffer to completed lines like the scrollback presenter', () => {
    setProcessEnv({ FORCE_COLOR: '1', NO_COLOR: undefined, TERM: 'xterm-256color' });
    const { term, presenter } = makePresenter({ FORCE_COLOR: '1' });
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    const before = term.output().length;
    presenter.writeToken('partial');
    expect(term.output().length).toBe(before);
    presenter.writeToken(' done\n');
    expect(term.output()).toContain('partial done');
    presenter.writeToken('tail');
    presenter.flushTokens();
    expect(term.output()).toContain('tail');
    presenter.dispose();
  });

  it('renders a 1000-event stream without dropping lines', () => {
    setProcessEnv({ FORCE_COLOR: '1', NO_COLOR: undefined, TERM: 'xterm-256color' });
    const { term, presenter } = makePresenter({ FORCE_COLOR: '1' });
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    for (let i = 0; i < 1000; i++) {
      presenter.renderEvent({ ...sampleEvent, id: String(i), message: `event ${i}` }, Date.now());
    }
    const out = term.output();
    // renderFrame re-emits all log lines each frame; the final frame contains all 1000 events.
    // Verify the first and last events are present in the output.
    expect(out).toContain('event 0');
    expect(out).toContain('event 999');
    presenter.dispose();
  });

  it('dumb / non-TTY degrades to plain output with no alt-screen', () => {
    setProcessEnv({ NO_COLOR: undefined, FORCE_COLOR: undefined, TERM: 'dumb' });
    const { term, presenter } = makePresenter({ TERM: 'dumb' }, 80, 24);
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    presenter.renderEvent(sampleEvent, Date.now());
    const out = term.output();
    expect(out).not.toContain('\x1b[?1049h');
    expect(out).toContain('Planning step 1');
    presenter.dispose();
    expect(term.output()).not.toContain('\x1b[?1049h');
  });
});

describe('fullscreen prototype degradation (#171 spike)', () => {
  it('NO_COLOR: frame is plain text with zero ESC sequences', () => {
    setProcessEnv({ NO_COLOR: '1', FORCE_COLOR: undefined, TERM: 'xterm-256color' });
    const { term, presenter } = makePresenter({ NO_COLOR: '1' });
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    presenter.renderEvent(sampleEvent, Date.now());
    const out = term.output();
    expect(out).not.toContain('\x1b');
    expect(out).toContain('Planning step 1');
    presenter.dispose();
    expect(term.output()).not.toContain('\x1b');
  });

  it('screen-reader: no alt-screen, no box drawing, type-named lines', () => {
    const { term, presenter } = makePresenter({ CODETHON_SCREEN_READER: '1' });
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    presenter.renderEvent(sampleEvent, Date.now());
    const out = term.output();
    expect(out).not.toContain('\x1b[?1049h');
    expect(out).not.toContain('│');
    expect(out).toContain('plan created: Planning step 1');
  });

  it('receipt exits alt-screen once and leaves the receipt in scrollback', () => {
    setProcessEnv({ FORCE_COLOR: '1', NO_COLOR: undefined, TERM: 'xterm-256color' });
    const { term, presenter } = makePresenter({ FORCE_COLOR: '1' });
    presenter.renderStart({ goal: 'g', model: 'm', sessionId: 's', journalPath: 'j', askMode: false, dryRun: false });
    presenter.renderReceipt(
      { success: true, summary: 'all done', iterations: 1, elapsed: 1, errors: [] } as any,
      'journal/path.jsonl',
    );
    const out = term.output();
    expect(out.split('\x1b[?1049l').length - 1).toBe(1);
    // Receipt survives after alt-screen exit, as plain scrollback lines.
    const afterExit = out.slice(out.indexOf('\x1b[?1049l'));
    expect(afterExit).toContain('DONE — all done');
    presenter.dispose();
    expect(term.output().split('\x1b[?1049l').length - 1).toBe(1);
  });

  it('pure frame renderer honors screen-reader mode', () => {
    const mode = resolveDisplayMode({ CODETHON_SCREEN_READER: '1' }, { isTTY: true });
    const state = createFullscreenFrameState();
    state.goal = 'g';
    state.model = 'm';
    state.log = ['  Plan      0s  hello'];
    const lines = renderFullscreenLines(state, { columns: 80, rows: 24 }, mode);
    expect(lines.join('\n')).not.toContain('│');
    expect(lines[0]).toContain('CodeThon Auto Runtime');
  });

  it('flag gate helper reads CODETHON_TUI=fullscreen only', () => {
    expect(isFullscreenPrototypeEnabled({ CODETHON_TUI: 'fullscreen' })).toBe(true);
    expect(isFullscreenPrototypeEnabled({ CODETHON_TUI: '1' })).toBe(false);
    expect(isFullscreenPrototypeEnabled({})).toBe(false);
  });
});

import { PassThrough, Writable } from 'stream';
import readline from 'readline';
import { resolveDisplayContext, type DisplayContext } from '../../src/tui/scrollback-presenter';

/**
 * Fake-terminal harness (P3-15, #108): stream-injected stdin/stdout
 * with mutable size + real readline keypress parsing, so resize,
 * paste, approval, and steering flows are testable in PR CI without
 * a TTY. Real-PTY scenarios live in __tests__/pty-smoke.test.ts
 * (gated, advisory).
 */

export interface FakeTerminalOptions {
  columns?: number;
  rows?: number;
  isTTY?: boolean;
  env?: Record<string, string>;
}

export interface CapturedKeypress {
  sequence: string;
  name?: string;
  ctrl: boolean;
  meta: boolean;
}

export class FakeTerminal {
  readonly stdin: PassThrough & { isTTY: boolean };
  readonly stdout: Writable & { columns: number; rows: number; isTTY: boolean };
  readonly env: Record<string, string>;
  readonly isTTY: boolean;
  private chunks: string[] = [];

  constructor(options: FakeTerminalOptions = {}) {
    this.isTTY = options.isTTY ?? true;
    this.env = options.env ?? {};
    this.stdin = new PassThrough() as FakeTerminal['stdin'];
    this.stdin.isTTY = this.isTTY;
    this.stdout = new Writable({
      write: (chunk, _encoding, callback) => {
        this.chunks.push(String(chunk));
        callback();
      },
    }) as FakeTerminal['stdout'];
    this.stdout.columns = options.columns ?? 80;
    this.stdout.rows = options.rows ?? 24;
    this.stdout.isTTY = this.isTTY;
  }

  output(): string {
    return this.chunks.join('');
  }

  clear(): void {
    this.chunks = [];
  }

  /** Resize the fake terminal and emit 'resize' on stdout, like a real TTY. */
  resize(columns: number, rows: number): void {
    this.stdout.columns = columns;
    this.stdout.rows = rows;
    this.stdout.emit('resize');
  }

  writeInput(data: string | Buffer): void {
    this.stdin.write(data);
  }

  /** DisplayContext for the presenter bound to these fake streams. */
  displayContext(overrides: Partial<DisplayContext> = {}): DisplayContext {
    return resolveDisplayContext({
      stdin: this.stdin as unknown as DisplayContext['stdin'],
      stdout: this.stdout as DisplayContext['stdout'],
      columns: this.stdout.columns,
      rows: this.stdout.rows,
      isTTY: this.isTTY,
      env: this.env,
      ...overrides,
    });
  }

  /**
   * Attach a real readline interface (terminal mode) to the fake stdin
   * so keypress parsing behaves realistically: arrows, control keys,
   * and bracketed-paste sequences arrive as parsed keypress events.
   * Echo goes to a discard sink unless echoToStdout is set.
   */
  private keypressParsingAttached = false;

  attachReadline(options: { echoToStdout?: boolean } = {}): {
    rl: readline.Interface;
    keypresses: CapturedKeypress[];
    lines: string[];
    close: () => void;
  } {
    // Real keypress parsing (arrows/control/paste sequences) requires
    // emitKeypressEvents on the stream before the interface is created.
    if (!this.keypressParsingAttached) {
      readline.emitKeypressEvents(this.stdin);
      this.keypressParsingAttached = true;
    }
    // Node's readline disables cursor-editing keys (arrows/home/backspace)
    // when the parent shell exports TERM=dumb — correct for real dumb
    // terminals, wrong for this harness, which simulates a full TTY. CI
    // never sets TERM=dumb, but local agent shells do, which made the
    // arrow-key test fail only outside CI. Neutralize it for the
    // interface's lifetime and restore the original on close.
    const savedTerm = process.env.TERM;
    const hadDumbTerm = (savedTerm ?? '').toLowerCase() === 'dumb';
    if (hadDumbTerm) process.env.TERM = 'xterm';
    const restoreTerm = (): void => {
      if (!hadDumbTerm) return;
      if (savedTerm === undefined) delete process.env.TERM;
      else process.env.TERM = savedTerm;
    };
    const sink = new Writable({ write: (_c, _e, cb) => cb() });
    const rl = readline.createInterface({
      input: this.stdin,
      output: options.echoToStdout ? this.stdout : sink,
      terminal: true,
    });
    rl.once('close', restoreTerm);
    const keypresses: CapturedKeypress[] = [];
    const lines: string[] = [];
    this.stdin.on('keypress', (sequence: string, key: readline.Key) => {
      keypresses.push({
        sequence: sequence ?? '',
        name: key?.name,
        ctrl: key?.ctrl === true,
        meta: key?.meta === true,
      });
    });
    rl.on('line', (line: string) => lines.push(line));
    return { rl, keypresses, lines, close: () => rl.close() };
  }
}

/** Let queued stream/readline work run. */
export function tick(times = 2): Promise<void> {
  return new Promise((resolve) => {
    let remaining = times;
    const step = () => {
      remaining--;
      if (remaining <= 0) resolve();
      else setImmediate(step);
    };
    setImmediate(step);
  });
}

/**
 * Normalize captured output for snapshot assertions: strip ANSI,
 * replace ISO timestamps and generated session/run ids with stable
 * placeholders so snapshots don't churn on every run.
 */
export function normalizeForSnapshot(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '')
    .replace(/\x1b\][^\x07]*\x07/g, '')
    .replace(/\b\d{4}-\d{2}-\d{2}T[\w.:+-]+/g, '<session>')
    .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, '<ts>')
    .replace(/\brun-[\w-]+/g, '<run>')
    .replace(/\bappr-[0-9a-f]+/g, '<approval>');
}

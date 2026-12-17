import { PassThrough, Writable } from 'stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promptInput } from '../src/utils/prompt';

/**
 * readHiddenLine (password prompts, e.g. `ct auth add` API key entry) is
 * private; these tests drive it through promptInput with fake TTY streams.
 * Real terminals deliver Enter as \r in raw mode (ICRNL is off), so the
 * hidden reader must finish on \r — pasted keys ending with \r\n must
 * still arrive in full.
 */

type FakeTTY = PassThrough & { isTTY: boolean; isRaw: boolean; setRawMode(value: boolean): FakeTTY };

function makeFakeTTY(): FakeTTY {
  const stdin = new PassThrough() as FakeTTY;
  stdin.isTTY = true;
  stdin.isRaw = false;
  stdin.setRawMode = (value: boolean) => {
    stdin.isRaw = value;
    return stdin;
  };
  return stdin;
}

function makeFakeStdout(): Writable & { isTTY: boolean } {
  const stdout = new Writable({
    write: (_chunk, _encoding, callback) => callback(),
  }) as Writable & { isTTY: boolean };
  stdout.isTTY = true;
  return stdout;
}

const realStdin = process.stdin;
const realStdout = process.stdout;

function installFakes(stdin: FakeTTY, stdout: Writable & { isTTY: boolean }): void {
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true, writable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true, writable: true });
}

function restoreStreams(): void {
  Object.defineProperty(process, 'stdin', { value: realStdin, configurable: true, writable: true });
  Object.defineProperty(process, 'stdout', { value: realStdout, configurable: true, writable: true });
}

/** Let queued stream work run. */
function tick(times = 4): Promise<void> {
  return new Promise((resolve) => {
    let remaining = times;
    const step = (): void => {
      remaining -= 1;
      if (remaining <= 0) resolve();
      else setImmediate(step);
    };
    setImmediate(step);
  });
}

/** Resolve with whether the prompt settled within the budget (never hangs a red test). */
async function settlesWithin(promise: Promise<string>, ms: number): Promise<{ settled: boolean; value?: string }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<'__timeout__'>((resolve) => {
    timer = setTimeout(() => resolve('__timeout__'), ms);
  });
  const outcome = await Promise.race([
    promise.then((value) => ({ settled: true as const, value })),
    timeout.then(() => ({ settled: false as const })),
  ]);
  if (timer) clearTimeout(timer);
  return outcome;
}

const VALIDATE = (value: string): true | string => (value.trim().length > 0 ? true : 'Please enter an API key');

describe('promptInput password prompts (readHiddenLine)', () => {
  beforeEach(() => {
    process.env.CODETHON_SIMPLE_PROMPTS = '1';
  });

  afterEach(() => {
    restoreStreams();
    delete process.env.CODETHON_SIMPLE_PROMPTS;
  });

  it('finishes on carriage return: raw-mode Enter is \\r on real terminals', async () => {
    const stdin = makeFakeTTY();
    installFakes(stdin, makeFakeStdout());
    const prompt = promptInput({ message: 'Enter NVIDIA API key', password: true, validate: VALIDATE });
    stdin.write('sk-test-key-123');
    await tick();
    stdin.write('\r');
    const outcome = await settlesWithin(prompt, 1_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.value).toBe('sk-test-key-123');
  });

  it('accepts a pasted key ending with CRLF in full', async () => {
    const stdin = makeFakeTTY();
    installFakes(stdin, makeFakeStdout());
    const prompt = promptInput({ message: 'Enter NVIDIA API key', password: true, validate: VALIDATE });
    stdin.write('sk-pasted-456\r\n');
    const outcome = await settlesWithin(prompt, 1_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.value).toBe('sk-pasted-456');
  });

  it('strips bracketed-paste markers around a pasted key', async () => {
    const stdin = makeFakeTTY();
    installFakes(stdin, makeFakeStdout());
    const prompt = promptInput({ message: 'Enter NVIDIA API key', password: true, validate: VALIDATE });
    stdin.write('\x1b[200~sk-bp-789\x1b[201~');
    await tick();
    stdin.write('\r');
    const outcome = await settlesWithin(prompt, 1_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.value).toBe('sk-bp-789');
  });

  it('still finishes on newline-only Enter (cooked mode / piped input)', async () => {
    const stdin = makeFakeTTY();
    installFakes(stdin, makeFakeStdout());
    const prompt = promptInput({ message: 'Enter NVIDIA API key', password: true, validate: VALIDATE });
    stdin.write('sk-nl-1\n');
    const outcome = await settlesWithin(prompt, 1_000);
    expect(outcome.settled).toBe(true);
    expect(outcome.value).toBe('sk-nl-1');
  });
});

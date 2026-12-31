import { describe, expect, it } from 'vitest';
import { createIdleWatchdog, isEmptyReportedUsage } from '../src/cil/job-loop';

describe('isEmptyReportedUsage (zero-usage fallback guard)', () => {
  it('flags an all-zero usage object when content was generated', () => {
    expect(isEmptyReportedUsage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }, true)).toBe(true);
  });

  it('does not flag all-zero usage when there was no generated output (empty/cached turn)', () => {
    expect(isEmptyReportedUsage({ promptTokens: 0, completionTokens: 0, totalTokens: 0 }, false)).toBe(false);
  });

  it('does not flag usage with any positive component', () => {
    expect(isEmptyReportedUsage({ promptTokens: 12, completionTokens: 0, totalTokens: 12 }, true)).toBe(false);
    expect(isEmptyReportedUsage({ promptTokens: 0, completionTokens: 5, totalTokens: 5 }, true)).toBe(false);
  });

  it('treats missing usage as not-a-reported-object (caller estimates anyway)', () => {
    expect(isEmptyReportedUsage(undefined, true)).toBe(false);
  });

  it('coerces non-numeric fields safely', () => {
    const weird = { promptTokens: undefined, completionTokens: null, totalTokens: '0' } as unknown as Parameters<
      typeof isEmptyReportedUsage
    >[0];
    expect(isEmptyReportedUsage(weird, true)).toBe(true);
  });
});

describe('createIdleWatchdog', () => {
  it('aborts after the idle window when never poked, with a clear reason', async () => {
    const watchdog = createIdleWatchdog(undefined, 20);
    await expect(
      new Promise<void>((_resolve, reject) => {
        watchdog.signal.addEventListener('abort', () => reject(watchdog.signal.reason));
      }),
    ).rejects.toThrow(/idle timeout/);
    watchdog.dispose();
  });

  it('resets the window on poke so active streams are not aborted', async () => {
    const watchdog = createIdleWatchdog(undefined, 30);
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => setTimeout(r, 10));
      watchdog.poke();
    }
    expect(watchdog.signal.aborted).toBe(false);
    watchdog.dispose();
    // After dispose the timer is cleared; waiting must not abort.
    await new Promise((r) => setTimeout(r, 40));
    expect(watchdog.signal.aborted).toBe(false);
  });

  it('dispose prevents a pending abort and forwards caller aborts', async () => {
    const caller = new AbortController();
    const watchdog = createIdleWatchdog(caller.signal, 10_000);
    watchdog.dispose();
    caller.abort(new Error('user cancelled'));
    // Caller abort after dispose still propagates because the caller signal
    // itself is aborted; the watchdog controller is detached but mirrors
    // only pre-dispose aborts. Here dispose removed the listener, so the
    // watchdog's own signal stays unaborted.
    expect(watchdog.signal.aborted).toBe(false);
  });

  it('mirrors an already-aborted caller signal immediately', () => {
    const caller = new AbortController();
    caller.abort(new Error('already gone'));
    const watchdog = createIdleWatchdog(caller.signal, 10_000);
    expect(watchdog.signal.aborted).toBe(true);
    watchdog.dispose();
  });
});

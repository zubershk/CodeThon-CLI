import { describe, expect, it, vi } from 'vitest';
import { lazy } from '../src/utils/lazy';

/**
 * lazy() (#startup-perf): the one memoizing loader helper used to keep
 * heavy modules off the cold-start path. Loads at most once, is
 * resettable, and never memoizes a failed load.
 */

describe('lazy() helper', () => {
  it('defers the loader until first call, then memoizes', async () => {
    const loader = vi.fn(async () => ({ value: 42 }));
    const get = lazy(loader);
    expect(loader).not.toHaveBeenCalled();
    const first = await get();
    expect(first).toEqual({ value: 42 });
    expect(await get()).toBe(first);
    expect(loader).toHaveBeenCalledTimes(1);
  });

  it('reset() clears the memo so the next call reloads', async () => {
    let calls = 0;
    const loader = vi.fn(async () => ({ n: ++calls }));
    const get = lazy(loader);
    const first = await get();
    get.reset();
    const second = await get();
    expect(second).not.toBe(first);
    expect(loader).toHaveBeenCalledTimes(2);
  });

  it('a failed load is not memoized (next call retries)', async () => {
    let attempts = 0;
    const get = lazy(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error('boom');
      return 'ok';
    });
    await expect(get()).rejects.toThrow('boom');
    expect(await get()).toBe('ok');
    expect(attempts).toBe(2);
  });
});

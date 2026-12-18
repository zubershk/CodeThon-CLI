/**
 * Memoizing async loader (#startup-perf): the single helper for keeping
 * heavy modules (AI SDK, interactive UI libs, command graphs) off the
 * cold-start path. The loader runs at most once; concurrent callers share
 * one in-flight promise; a failed load is NOT memoized, so the next call
 * retries; reset() clears the memo (tests / hot reload).
 *
 * Usage:
 *   const loadAi = lazy(() => import('../llm/index'));
 *   const ai = await loadAi(); // first real use only
 */
export interface LazyLoader<T> {
  (): Promise<T>;
  /** Forget the memoized value/promise; the next call loads again. */
  reset(): void;
}

export function lazy<T>(loader: () => Promise<T>): LazyLoader<T> {
  let promise: Promise<T> | null = null;
  const get = (() => {
    if (promise === null) {
      promise = loader().catch((err) => {
        promise = null;
        throw err;
      });
    }
    return promise;
  }) as LazyLoader<T>;
  get.reset = () => {
    promise = null;
  };
  return get;
}

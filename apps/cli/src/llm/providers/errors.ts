/**
 * Typed provider failure. `message` keeps the historical
 * "<Provider> API error <status>: <body>" shape so existing message-based
 * formatting (utils/api-error) keeps working, while structured fields let
 * retry/routing logic classify without string matching.
 */
export class ProviderError extends Error {
  readonly statusCode?: number;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly provider?: string;

  constructor(
    message: string,
    opts: { statusCode?: number; retryable?: boolean; retryAfterMs?: number; provider?: string; cause?: unknown } = {},
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = 'ProviderError';
    this.statusCode = opts.statusCode;
    this.provider = opts.provider;
    this.retryAfterMs = opts.retryAfterMs;
    this.retryable = opts.retryable ?? ProviderError.isRetryableStatus(opts.statusCode, message);
  }

  static isRetryableStatus(statusCode: number | undefined, message = ''): boolean {
    if (statusCode !== undefined) {
      return (
        statusCode === 408 ||
        statusCode === 409 ||
        statusCode === 425 ||
        statusCode === 429 ||
        (statusCode >= 500 && statusCode <= 599)
      );
    }
    return /fetch failed|network|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|socket|timeout/i.test(message);
  }

  static parseRetryAfterMs(headers: Record<string, string> | undefined, message = ''): number | undefined {
    const header = headers?.['retry-after'];
    if (header) {
      const seconds = Number(header);
      if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
      const dateMs = Date.parse(header);
      if (!Number.isNaN(dateMs)) return Math.max(0, dateMs - Date.now());
    }
    const match = message.match(/retry[- ]after[:\s]+(\d+)\s*(s|ms|sec|seconds)?/i);
    if (match) {
      const value = Number(match[1]);
      return match[2]?.toLowerCase().startsWith('ms') ? value : value * 1000;
    }
    return undefined;
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

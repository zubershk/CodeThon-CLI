import { describe, expect, it, vi } from 'vitest';

const mockGetLLMConfig = vi.hoisted(() => vi.fn());

vi.mock('../src/utils/config', () => ({
  getLLMConfig: mockGetLLMConfig,
}));

import {
  API_VARS,
  friendlyAgentError,
  formatApiError,
  hasAnyApiKey,
  isAuthError,
  isQuotaError,
} from '../src/utils/api-error';

const originalEnv = process.env;

beforeEach(() => {
  vi.resetAllMocks();
  process.env = { ...originalEnv };
  mockGetLLMConfig.mockReturnValue({ provider: 'openai' } as never);
});

afterEach(() => {
  process.env = originalEnv;
});

describe('hasAnyApiKey', () => {
  it('returns true when any known API key env var is set', () => {
    process.env.OPENAI_API_KEY = 'sk-test';
    expect(hasAnyApiKey()).toBe(true);
    delete process.env.OPENAI_API_KEY;
  });

  it('returns false when no API key env vars are set', () => {
    for (const v of API_VARS) delete process.env[v];
    expect(hasAnyApiKey()).toBe(false);
  });
});

describe('isAuthError', () => {
  it('matches 401/403/429/500 status codes', () => {
    expect(isAuthError(new Error('401 Unauthorized'))).toBe(true);
    expect(isAuthError(new Error('403 Forbidden'))).toBe(true);
    expect(isAuthError(new Error('429 Too Many Requests'))).toBe(true);
    expect(isAuthError(new Error('500 Internal Server Error'))).toBe(true);
  });

  it('matches unauthorized/forbidden/no api key messages', () => {
    expect(isAuthError(new Error('unauthorized access'))).toBe(true);
    expect(isAuthError(new Error('forbidden'))).toBe(true);
    expect(isAuthError(new Error('no api key provided'))).toBe(true);
    expect(isAuthError(new Error('not a valid api key'))).toBe(true);
    expect(isAuthError(new Error('insufficient quota'))).toBe(true);
  });

  it('returns false for unrelated errors', () => {
    expect(isAuthError(new Error('network timeout'))).toBe(false);
    expect(isAuthError(new Error('something went wrong'))).toBe(false);
    expect(isAuthError('plain string error')).toBe(false);
  });
});

describe('isQuotaError', () => {
  it('matches 429 and quota/exceeded messages', () => {
    expect(isQuotaError(new Error('429 Too Many Requests'))).toBe(true);
    expect(isQuotaError(new Error('insufficient quota'))).toBe(true);
    expect(isQuotaError(new Error('quota exceeded'))).toBe(true);
    expect(isQuotaError(new Error('exceeded limit'))).toBe(true);
  });

  it('returns false for non-quota errors', () => {
    expect(isQuotaError(new Error('401 Unauthorized'))).toBe(false);
    expect(isQuotaError(new Error('network timeout'))).toBe(false);
  });
});

describe('formatApiError', () => {
  it('returns the raw message when the error is not an auth error', () => {
    const result = formatApiError(new Error('network timeout'), 'openai');
    expect(result).toBe('network timeout');
  });

  it('returns the raw message when provider has no setup entry', () => {
    const result = formatApiError(new Error('401 Unauthorized'), 'unknown-provider');
    expect(result).toBe('401 Unauthorized');
  });

  it('formats an auth error for a provider with an env var', () => {
    const result = formatApiError(new Error('401 Unauthorized'), 'groq');
    expect(result).toContain('No valid API key for Groq.');
    expect(result).toContain('GROQ_API_KEY');
    expect(result).toContain('Set GROQ_API_KEY in your .env file:');
  });

  it('includes the billing URL for quota errors', () => {
    const result = formatApiError(new Error('429 quota exceeded'), 'groq');
    expect(result).toContain('Groq quota exceeded.');
    expect(result).toContain('https://console.groq.com/keys');
  });

  it('includes quota exceeded lines when the error is a quota error', () => {
    const result = formatApiError(new Error('429 quota exceeded'), 'nvidia');
    expect(result).toContain('NVIDIA quota exceeded.');
    expect(result).toContain('Check your billing at:');
  });

  it('indicates local providers need no API key', () => {
    const result = formatApiError(new Error('401 Unauthorized'), 'ollama');
    expect(result).toContain('is a local provider — no API key needed.');
  });

  it('falls back to getLLMConfig provider when no name is given', () => {
    mockGetLLMConfig.mockReturnValue({ provider: 'nvidia' } as never);
    const result = formatApiError(new Error('401 Unauthorized'));
    expect(result).toContain('NVIDIA');
  });

  it('preserves the real provider detail (403 authorization body) alongside guidance', () => {
    const result = formatApiError(
      new Error('NVIDIA API error 403: {"status":403,"detail":"Authorization failed"}'),
      'nvidia',
    );
    expect(result).toContain('No valid API key for NVIDIA.');
    expect(result).toContain('Provider detail:');
    expect(result).toContain('Authorization failed');
    expect(result).toContain('403');
  });
});

describe('friendlyAgentError', () => {
  it('wraps formatApiError with a header and doctor hint', () => {
    const result = friendlyAgentError(new Error('401 Unauthorized'));
    expect(result).toContain('AI service unavailable.');
    expect(result).toContain('/doctor inside ct');
  });
});

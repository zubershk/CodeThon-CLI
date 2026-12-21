import type { ProviderType } from '@codethon/shared-types';

/**
 * Canonical probe endpoints per hosted provider (#272).
 *
 * Single source for the URLs used to validate a key (`ct auth add`,
 * `ct auth test`), diagnose it (`ct doctor`), and onboard it
 * (`ct onboard`). Anthropic keeps its messages endpoint shape for
 * auth probes; every other provider is probed through `/models`.
 */
export const PROVIDER_PROBE_URLS: Partial<Record<ProviderType, string>> = {
  openai: 'https://api.openai.com/v1/models',
  anthropic: 'https://api.anthropic.com/v1/messages',
  groq: 'https://api.groq.com/openai/v1/models',
  nvidia: 'https://integrate.api.nvidia.com/v1/models',
  deepseek: 'https://api.deepseek.com/v1/models',
  together: 'https://api.together.ai/v1/models',
};

/**
 * Probe URL for a provider. A configured custom endpoint (`baseURL`,
 * already resolved by `getLLMConfig()`) wins over the public API for
 * every provider except Anthropic (its SDK endpoint shape is kept).
 */
export function getProviderProbeUrl(provider: string, baseURL?: string): string | undefined {
  const custom = baseURL?.trim();
  if (custom && provider !== 'anthropic') {
    return `${custom.replace(/\/+$/, '')}/models`;
  }
  return PROVIDER_PROBE_URLS[provider as ProviderType];
}

/** Headers for a probe request; Anthropic wants x-api-key + a version. */
export function providerProbeHeaders(provider: string, apiKey: string): Record<string, string> {
  const headers: Record<string, string> = { Authorization: `Bearer ${apiKey}` };
  if (provider === 'anthropic') {
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = '2023-06-01';
  }
  return headers;
}

/**
 * Endpoint that lists the models a provider serves (#273), used by
 * live model discovery. Differs from the auth probe for Anthropic
 * (a `/v1/models` list exists) and the local runtimes (Ollama's
 * native `/api/tags`, LM Studio's OpenAI-compatible `/v1/models`).
 */
export function getModelsListUrl(provider: string, baseURL?: string): string | undefined {
  const custom = baseURL?.trim().replace(/\/+$/, '');
  if (provider === 'ollama') return `${custom || 'http://localhost:11434'}/api/tags`;
  if (provider === 'local-server') return `${custom || 'http://localhost:1234/v1'}/models`;
  if (provider === 'anthropic') return `${custom || 'https://api.anthropic.com'}/v1/models`;
  return getProviderProbeUrl(provider, custom);
}

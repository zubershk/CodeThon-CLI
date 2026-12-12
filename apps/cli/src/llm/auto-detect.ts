import type { ProviderConfig } from './providers/index';
import { MODEL_REGISTRY, PROVIDER_ENV_KEYS } from './model-registry';

export interface DetectedModel extends ProviderConfig {
  displayName: string;
  contextWindow: number;
}

export async function detectAvailableModels(): Promise<DetectedModel[]> {
  const available: DetectedModel[] = [];

  // Check cloud providers by env vars
  const nvidiaFallbackKey = process.env.OPENAI_API_KEY?.startsWith('nvapi-') ? process.env.OPENAI_API_KEY : undefined;

  for (const info of MODEL_REGISTRY) {
    const envKey = PROVIDER_ENV_KEYS[info.provider];
    if (!envKey) continue;
    let apiKey = process.env[envKey];
    // NVIDIA models: also accept nvapi-* key stored in OPENAI_API_KEY
    if (!apiKey && info.provider === 'nvidia' && nvidiaFallbackKey) {
      apiKey = nvidiaFallbackKey;
    }
    if (apiKey) {
      available.push({
        provider: info.provider,
        modelId: info.modelId,
        apiKey,
        displayName: info.displayName,
        contextWindow: info.contextWindow,
        costPer1MTokens: info.pricing ?? { input: 0, output: 0 },
      });
    }
  }

  // Check for local Ollama
  try {
    const response = await fetch('http://localhost:11434/api/tags', { signal: AbortSignal.timeout(2000) });
    if (response.ok) {
      const data = await response.json() as { models: { name: string }[] };
      for (const model of data.models || []) {
        available.push({
          provider: 'ollama',
          modelId: model.name,
          baseURL: 'http://localhost:11434',
          displayName: `Ollama: ${model.name}`,
          contextWindow: 4096,
          costPer1MTokens: { input: 0, output: 0 },
        });
      }
    }
  } catch { /* Ollama not running */ }

  // Check for LM Studio (port 1234)
  try {
    const response = await fetch('http://localhost:1234/v1/models', { signal: AbortSignal.timeout(1000) });
    if (response.ok) {
      const data = await response.json() as { data: { id: string }[] };
      for (const model of data.data || []) {
        available.push({
          provider: 'local-server',
          modelId: model.id,
          baseURL: 'http://localhost:1234/v1',
          displayName: `LM Studio: ${model.id}`,
          contextWindow: 4096,
          costPer1MTokens: { input: 0, output: 0 },
        });
      }
    }
  } catch { /* LM Studio not running */ }

  // Check for LocalAI (port 8080)
  try {
    const response = await fetch('http://localhost:8080/v1/models', { signal: AbortSignal.timeout(1000) });
    if (response.ok) {
      const data = await response.json() as { data: { id: string }[] };
      for (const model of data.data || []) {
        available.push({
          provider: 'local-server',
          modelId: model.id,
          baseURL: 'http://localhost:8080/v1',
          displayName: `LocalAI: ${model.id}`,
          contextWindow: 4096,
          costPer1MTokens: { input: 0, output: 0 },
        });
      }
    }
  } catch { /* LocalAI not running */ }

  return available;
}

export function rankModelsByUseCase(
  models: DetectedModel[],
  useCase: 'quick' | 'code-generation' | 'analysis' | 'research'
): DetectedModel[] {
  const priorityMap: Record<string, Record<string, number>> = {
    quick: {
      'ollama': 10,
      'groq': 9,
      'local-server': 8,
      'deepseek': 6,
      'nvidia': 7,
      'together': 5,
      'openai': 4,
      'anthropic': 3,
    },
    'code-generation': {
      'anthropic': 10,
      'openai': 9,
      'deepseek': 8,
      'together': 6,
      'nvidia': 7,
      'groq': 5,
      'ollama': 4,
      'local-server': 3,
    },
    analysis: {
      'anthropic': 10,
      'openai': 9,
      'groq': 7,
      'deepseek': 7,
      'nvidia': 6,
      'together': 6,
      'ollama': 4,
      'local-server': 3,
    },
    research: {
      'anthropic': 10,
      'openai': 9,
      'deepseek': 7,
      'together': 6,
      'groq': 6,
      'nvidia': 5,
      'ollama': 3,
      'local-server': 2,
    },
  };

  const priorities = priorityMap[useCase] || priorityMap.quick;

  return [...models].sort((a, b) => {
    const aPrio = priorities[a.provider] || 0;
    const bPrio = priorities[b.provider] || 0;
    if (bPrio !== aPrio) return bPrio - aPrio;
    return b.contextWindow - a.contextWindow;
  });
}

export async function displayModelSelector(models: DetectedModel[]): Promise<DetectedModel> {
  if (models.length === 0) {
    throw new Error('No LLM models detected. Set at least one API key (OPENAI_API_KEY, ANTHROPIC_API_KEY, GROQ_API_KEY) or run Ollama locally.');
  }

  if (models.length === 1) {
    return models[0];
  }

  console.log('\nAvailable LLM models:\n');
  for (let i = 0; i < models.length; i++) {
    const m = models[i];
    const costStr = m.costPer1MTokens && m.costPer1MTokens.input === 0 && m.costPer1MTokens.output === 0
      ? 'FREE'
      : `$${m.costPer1MTokens?.input || '?'}/${m.costPer1MTokens?.output || '?'} per 1M tokens`;
    const cw = `${(m.contextWindow / 1000).toFixed(0)}K ctx`;
    console.log(`  ${i + 1}. ${m.displayName.padEnd(40)} [${m.provider.padEnd(12)}] ${costStr.padEnd(20)} ${cw}`);
  }

  return models[0];
}

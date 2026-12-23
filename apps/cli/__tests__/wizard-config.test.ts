import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getLLMConfig } from '../src/utils/config';
import { configGetCommand, configSetCommand, configValidateCommand, validateConfigKey } from '../src/commands/config';

const tempDirs: string[] = [];
let originalHome: string | undefined;

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  originalHome = process.env.CODETHON_HOME;
  const home = tempDir('codethon-wizard-config-home-');
  process.env.CODETHON_HOME = home;
});

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
  if (originalHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = originalHome;
});

describe('llm config key validation (#289)', () => {
  it('accepts valid provider values', () => {
    expect(validateConfigKey('llm.provider', 'nvidia')).toBeNull();
    expect(validateConfigKey('llm.provider', 'openai')).toBeNull();
    expect(validateConfigKey('llm.provider', 'ollama')).toBeNull();
    expect(validateConfigKey('llm.provider', 'local-server')).toBeNull();
  });

  it('rejects invalid provider values', () => {
    expect(validateConfigKey('llm.provider', 'not-a-provider')).toContain('provider');
  });

  it('validates model, baseURL, temperature, maxTokens', () => {
    expect(validateConfigKey('llm.model', 'z-ai/glm-5.3-flash')).toBeNull();
    expect(validateConfigKey('llm.model', '')).toContain('non-empty');
    expect(validateConfigKey('llm.baseURL', 'https://example.com')).toBeNull();
    expect(validateConfigKey('llm.temperature', 0.7)).toBeNull();
    expect(validateConfigKey('llm.temperature', 99)).toContain('between 0 and 2');
    expect(validateConfigKey('llm.maxTokens', 8192)).toBeNull();
    expect(validateConfigKey('llm.maxTokens', 0)).toContain('between 1 and');
  });
});

describe('ct config set/get for llm.* keys (#289)', () => {
  it('round-trips provider, model, temperature, maxTokens via config set/get', () => {
    configSetCommand('llm.provider', 'openai');
    configSetCommand('llm.model', 'gpt-4o-mini');
    configSetCommand('llm.temperature', '0.7');
    configSetCommand('llm.maxTokens', '4096');

    const live = getLLMConfig();
    expect(live.provider).toBe('openai');
    expect(live.model).toBe('gpt-4o-mini');
    expect(live.temperature).toBe(0.7);
    expect(live.maxTokens).toBe(4096);

    const got = configGetCommand('llm.provider');
    expect(got.success).toBe(true);
    expect(got.data?.value).toBe('openai');

    const gotModel = configGetCommand('llm.model');
    expect(gotModel.success).toBe(true);
    expect(gotModel.data?.value).toBe('gpt-4o-mini');
  });

  it('writes llm keys to the layered file as well', () => {
    configSetCommand('llm.provider', 'anthropic', { homeDir: process.env.CODETHON_HOME! });
    const file = path.join(process.env.CODETHON_HOME!, 'codethon.jsonc');
    const content = JSON.parse(fs.readFileSync(file, 'utf-8'));
    expect(content.llm.provider).toBe('anthropic');
  });

  it('rejects invalid llm values without writing', () => {
    const before = configSetCommand('llm.provider', 'nvidia');
    expect(before.success).toBe(true);

    const bad = configSetCommand('llm.temperature', '99');
    expect(bad.success).toBe(false);

    const live = getLLMConfig();
    expect(live.temperature).toBe(0.3); // unchanged default
  });
});

describe('ct config validate for llm.* keys (#289)', () => {
  it('passes when llm keys are valid in the layered file', () => {
    const home = process.env.CODETHON_HOME!;
    fs.writeFileSync(
      path.join(home, 'codethon.jsonc'),
      JSON.stringify({ llm: { provider: 'nvidia', model: 'z-ai/glm-5.3-flash', temperature: 0.5 } }),
    );
    const result = configValidateCommand({
      homeDir: home,
      cwd: home,
      validateProvider: () => ({ ok: true }),
    });
    expect(result.success).toBe(true);
  });

  it('fails when llm keys are invalid in the layered file', () => {
    const home = process.env.CODETHON_HOME!;
    fs.writeFileSync(path.join(home, 'codethon.jsonc'), JSON.stringify({ llm: { temperature: 99 } }));
    const result = configValidateCommand({
      homeDir: home,
      cwd: home,
      validateProvider: () => ({ ok: true }),
    });
    expect(result.success).toBe(false);
    const problems = result.data?.problems as string[];
    expect(problems.some((p: string) => p.includes('temperature'))).toBe(true);
  });
});

describe('wizard settings via env vars (#289)', () => {
  it('API key from env var is reflected in getLLMConfig', () => {
    process.env.NVIDIA_API_KEY = 'nvapi-test-key-12345';
    const live = getLLMConfig();
    expect(live.apiKey).toBe('nvapi-test-key-12345');
  });

  it('baseURL from env var wins over stored config', () => {
    process.env.NVIDIA_BASE_URL = 'https://custom.nvidia.endpoint';
    configSetCommand('llm.baseURL', 'https://stored.endpoint');
    const live = getLLMConfig();
    expect(live.baseURL).toBe('https://custom.nvidia.endpoint');
  });
});

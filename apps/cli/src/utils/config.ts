import Conf from 'conf';
import fs from 'fs';
import path from 'path';
import type { ProviderType } from '../llm/providers/index';
import { getOnboardingState } from '../features/onboarding';
import { getCodeThonHome } from './home';
import { writeFileAtomic } from './file-utils';
import { splitModelVariant } from '../llm/model-registry';
import type { FormatterConfig } from './formatters';
export { getCodeThonHome } from './home';

/** Compat snapshot evaluated at import time. Prefer getCodeThonHome()/getConfigPath() for the live value. */
const CONFIG_PATH = getCodeThonHome();

export interface LLMConfig {
  provider: ProviderType;
  apiKey?: string;
  model?: string;
  /** Custom endpoint override, persisted in user config (#121). Env vars win (see PROVIDER_BASE_URL_ENV). */
  baseURL?: string;
  /** Reasoning-effort variant parsed from a `model#variant` suffix (#165). */
  variant?: string;
  temperature?: number;
  maxTokens?: number;
}

interface ConfigSchema {
  llm: LLMConfig;
  recentRepos: string[];
  formatter?: FormatterConfig;
}

// Lazily created so CODETHON_HOME set by a host/test before first use is honoured.
let storeInstance: Conf<ConfigSchema> | null = null;

function getStore(): Conf<ConfigSchema> {
  if (!storeInstance) {
    storeInstance = new Conf<ConfigSchema>({
      projectName: 'codethon-cli',
      cwd: getCodeThonHome(),
      defaults: {
        llm: {
          provider: 'nvidia' as unknown as ProviderType,
          model: 'deepseek-ai/deepseek-v4-flash',
          temperature: 0.3,
          maxTokens: 4096,
        },
        recentRepos: [],
      },
    });
  }
  return storeInstance;
}

export const ENV_KEY_MAP: Record<string, string> = {
  openai: 'OPENAI_API_KEY',
  anthropic: 'ANTHROPIC_API_KEY',
  groq: 'GROQ_API_KEY',
  deepseek: 'DEEPSEEK_API_KEY',
  together: 'TOGETHER_API_KEY',
  nvidia: 'NVIDIA_API_KEY',
  'local-server': '',
  ollama: '',
};

// ─── Repo-scoped session state ────────────────────────────────────

function getSessionFile(): string {
  return path.join(getCodeThonHome(), 'sessions.json');
}

// Non-git identity is the deterministic canonical fallback key (see
// canonicalProjectKey); no identity is kept in process memory, so two
// processes outside a repo agree across restarts via sessions.json.

interface SessionMap {
  [repoRoot: string]: {
    projectId: string;
    lastUsed: string;
  };
}

function loadSessions(): SessionMap {
  const sessionFile = getSessionFile();
  if (!fs.existsSync(sessionFile)) return {};
  let parsed: SessionMap;
  try {
    parsed = JSON.parse(fs.readFileSync(sessionFile, 'utf-8'));
  } catch {
    // Back up the corrupt file once so the next save cannot silently
    // discard every repo->project mapping without a trace.
    const backupPath = `${sessionFile}.corrupt`;
    if (!fs.existsSync(backupPath)) {
      try {
        fs.copyFileSync(sessionFile, backupPath);
      } catch {
        /* ignore */
      }
    }
    console.error(
      `[codethon] warning: corrupt sessions file at ${sessionFile}; backing up to ${backupPath} and starting empty`,
    );
    return {};
  }
  // Compat shim: legacy entries were keyed by raw unresolved paths.
  // Normalize to canonical keys on read; on key collision keep the most
  // recently used entry. The next save persists only canonical keys.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const normalized: SessionMap = {};
  for (const [key, entry] of Object.entries(parsed)) {
    if (!entry || typeof entry.projectId !== 'string') continue;
    const canon = normalizeSessionKey(key);
    const existing = normalized[canon];
    if (!existing || (entry.lastUsed || '') > (existing.lastUsed || '')) {
      normalized[canon] = entry;
    }
  }
  return normalized;
}

function saveSessions(sessions: SessionMap): void {
  writeFileAtomic(getSessionFile(), JSON.stringify(sessions, null, 2));
}

function realpathOrResolved(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

/**
 * Canonical worktree root for startDir: walk up from the realpath of the
 * start directory to the first entry containing a .git entry (a directory
 * in a normal clone, a file in a linked worktree). Null outside a worktree.
 */
function findWorktreeRoot(startDir?: string): string | null {
  let dir = realpathOrResolved(startDir ?? process.cwd());
  while (true) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function getRepoRoot(startDir?: string): string | null {
  return findWorktreeRoot(startDir);
}

/**
 * The one canonical identity key for a project: the realpath of its
 * worktree root, so symlinks, relative spellings, and subdirectories of
 * the same repo all resolve to a single key. Outside a git worktree the
 * key is the realpath of the start directory itself - deterministic across
 * processes and restarts (persisted via sessions.json), with the documented
 * limitation that sibling subdirectories of a non-git tree are distinct keys.
 */
export function canonicalProjectKey(startDir?: string): string {
  return findWorktreeRoot(startDir) ?? realpathOrResolved(startDir ?? process.cwd());
}

function normalizeSessionKey(key: string): string {
  return canonicalProjectKey(key);
}

export function getSessionProjectId(repoRoot?: string): string | null {
  return loadSessions()[canonicalProjectKey(repoRoot)]?.projectId || null;
}

export function setSessionProjectId(projectId: string, repoRoot?: string): void {
  const sessions = loadSessions();
  sessions[canonicalProjectKey(repoRoot)] = { projectId, lastUsed: new Date().toISOString() };
  // No silent pruning: retention/GC is an explicit, reported policy
  // (P2 hardening slice), never a side effect of registering a repo.
  saveSessions(sessions);
}

export function listRecentRepos(): { repoRoot: string; projectId: string; lastUsed: string }[] {
  const sessions = loadSessions();
  return Object.entries(sessions)
    .map(([repoRoot, s]) => ({ repoRoot, projectId: s.projectId, lastUsed: s.lastUsed }))
    .sort((a, b) => b.lastUsed.localeCompare(a.lastUsed));
}

// ─── Backward compat shims ─────────────────────────────────────────

export function getCurrentProjectId(): string | null {
  return getSessionProjectId();
}

export function setCurrentProjectId(projectId: string | null, repoRoot?: string): void {
  const key = canonicalProjectKey(repoRoot);
  const sessions = loadSessions();
  if (projectId) {
    sessions[key] = { projectId, lastUsed: new Date().toISOString() };
  } else {
    delete sessions[key];
  }
  saveSessions(sessions);
}

// ─── LLM config ────────────────────────────────────────────────────

/** Per-provider base-URL env vars (#121). Precedence: this > CODETHON_BASE_URL > stored config > provider default. */
const PROVIDER_BASE_URL_ENV: Partial<Record<ProviderType, string>> = {
  openai: 'OPENAI_BASE_URL',
  anthropic: 'ANTHROPIC_BASE_URL',
  groq: 'GROQ_BASE_URL',
  deepseek: 'DEEPSEEK_BASE_URL',
  together: 'TOGETHER_BASE_URL',
  nvidia: 'NVIDIA_BASE_URL',
};

export function getLLMConfig(): LLMConfig {
  const config = getStore().get('llm');
  const envKey = ENV_KEY_MAP[config.provider];
  let apiKey = envKey ? process.env[envKey] || process.env[`CODETHON_${envKey}`] || '' : '';
  if (!apiKey && config.provider === 'nvidia') {
    const oaiKey = process.env.OPENAI_API_KEY || '';
    if (oaiKey.startsWith('nvapi-')) apiKey = oaiKey;
  }
  const baseEnvKey = PROVIDER_BASE_URL_ENV[config.provider];
  const envBaseURL = (baseEnvKey ? process.env[baseEnvKey] : undefined) || process.env.CODETHON_BASE_URL || undefined;
  // Variant suffix (#165): stored `model#variant` splits into a clean
  // model id (every downstream lookup expects it) + the variant field.
  const split: { modelId: string | undefined; variant?: string } = config.model
    ? splitModelVariant(config.model)
    : { modelId: config.model };
  return {
    ...config,
    apiKey: apiKey || config.apiKey,
    baseURL: envBaseURL || config.baseURL,
    model: split.modelId,
    variant: split.variant ?? config.variant,
  };
}

const LOCAL_PROVIDERS = new Set(['ollama', 'local-server']);

export function validateProviderConfig(): { ok: true } | { ok: false; message: string } {
  const config = getLLMConfig();
  if (LOCAL_PROVIDERS.has(config.provider)) return { ok: true };
  if (!config.apiKey) {
    const envKey = ENV_KEY_MAP[config.provider] || 'API_KEY';
    const onboarding = getOnboardingState();
    const looksPreviouslyConfigured =
      onboarding.completed && onboarding.provider === config.provider && onboarding.apiKeySet;

    return {
      ok: false,
      message: looksPreviouslyConfigured
        ? `Your ${config.provider} setup exists, but no usable API key could be loaded from secure storage or the environment. Run "ct auth add" to save the key again.`
        : `No API key for ${config.provider}. Set ${envKey}=<your-key> in your .env file or run "ct onboard" to configure.`,
    };
  }
  return { ok: true };
}

/** Format-on-edit config (#129). Disabled by default; CODETHON_FORMATTER=0 is a hard kill-switch. */
export function getFormatterConfig(): FormatterConfig {
  if (process.env.CODETHON_FORMATTER === '0') return false;
  return getStore().get('formatter') ?? false;
}

export function setFormatterConfig(config: FormatterConfig): void {
  getStore().set('formatter', config);
}

export function setLLMConfig(config: Partial<LLMConfig>): void {
  const current = getStore().get('llm');
  const { apiKey: _, ...safeConfig } = config;
  getStore().set('llm', { ...current, ...safeConfig });
}

export function getProjectsDir(): string {
  return path.join(getCodeThonHome(), 'projects');
}

export function getConfigPath(): string {
  return getCodeThonHome();
}

export function resetConfig(): void {
  getStore().clear();
  const onboardingPath = path.join(getCodeThonHome(), 'onboarding.json');
  try {
    if (fs.existsSync(onboardingPath)) fs.unlinkSync(onboardingPath);
  } catch {
    /* ignore */
  }
  // Don't clear sessions, just the global config
}

export { CONFIG_PATH };

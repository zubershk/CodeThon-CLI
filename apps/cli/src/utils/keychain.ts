import { spawnSync } from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from './home';
import { sanitizeEnv } from './env';

const SERVICE_NAME = 'codethon-cli';
const KNOWN_SECRET_KEYS = [
  'NVIDIA_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GROQ_API_KEY',
  'DEEPSEEK_API_KEY',
  'TOGETHER_API_KEY',
] as const;

function getCredPath(): string {
  return path.join(getCodeThonHome(), 'credentials.json');
}

function getWindowsSecretPath(key: string): string {
  return path.join(getCodeThonHome(), 'secrets', `${key}.txt`);
}

function runPowerShell(script: string, input?: string): { ok: boolean; stdout: string } {
  try {
    const result = spawnSync('powershell', ['-NoProfile', '-Command', script], {
      timeout: 5000,
      encoding: 'utf-8',
      windowsHide: true,
      input,
      env: sanitizeEnv(),
    });
    // PowerShell -Command exits 0 even when the script errors; stderr output means failure.
    return { ok: result.status === 0 && !(result.stderr || '').trim(), stdout: (result.stdout || '').trim() };
  } catch {
    return { ok: false, stdout: '' };
  }
}

// Windows DPAPI-backed secret files
async function winStore(key: string, value: string): Promise<boolean> {
  try {
    const secretPath = getWindowsSecretPath(key);
    fs.mkdirSync(path.dirname(secretPath), { recursive: true });
    const safePath = secretPath.replace(/'/g, "''");
    // Secret arrives via stdin, never interpolated into the script/argv.
    // Explicit module import: autoload of Microsoft.PowerShell.Security
    // fails on some hosts (e.g. GitHub windows runners) while still
    // exiting 0, which previously masked a failed store as success.
    const script = `
$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
$secret = [Console]::In.ReadToEnd().Trim()
$secure = ConvertTo-SecureString $secret -AsPlainText -Force
$encrypted = ConvertFrom-SecureString $secure
Set-Content -LiteralPath '${safePath}' -Value $encrypted
`;
    if (!runPowerShell(script, value).ok) return false;
    try {
      return fs.existsSync(secretPath) && fs.statSync(secretPath).size > 0;
    } catch {
      return false;
    }
  } catch {
    return false;
  }
}

async function winLoad(key: string): Promise<string | null> {
  try {
    const secretPath = getWindowsSecretPath(key);
    if (!fs.existsSync(secretPath)) return null;
    const safePath = secretPath.replace(/'/g, "''");
    const script = `
$ErrorActionPreference = 'Stop'
Import-Module Microsoft.PowerShell.Security -ErrorAction Stop
if (-not (Test-Path -LiteralPath '${safePath}')) { exit 2 }
$encrypted = (Get-Content -LiteralPath '${safePath}' -Raw).Trim()
if ([string]::IsNullOrWhiteSpace($encrypted)) { exit 3 }
$secure = ConvertTo-SecureString $encrypted
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
[System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
`;
    const result = runPowerShell(script);
    return result.ok ? result.stdout : null;
  } catch {
    return null;
  }
}

async function winRemove(key: string): Promise<boolean> {
  try {
    const secretPath = getWindowsSecretPath(key);
    if (!fs.existsSync(secretPath)) return true;
    fs.unlinkSync(secretPath);
    return true;
  } catch {
    return false;
  }
}

// Try macOS Keychain via security CLI
async function macStore(key: string, value: string): Promise<boolean> {
  try {
    const r = spawnSync('security', ['add-generic-password', '-s', SERVICE_NAME, '-a', key, '-w', value], {
      timeout: 5000,
      env: sanitizeEnv(),
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

async function macLoad(key: string): Promise<string | null> {
  try {
    const r = spawnSync('security', ['find-generic-password', '-s', SERVICE_NAME, '-a', key, '-w'], {
      timeout: 5000,
      encoding: 'utf-8',
      env: sanitizeEnv(),
    });
    if (r.status === 0) return (r.stdout || '').trim();
    return null;
  } catch {
    return null;
  }
}

async function macRemove(key: string): Promise<boolean> {
  try {
    const r = spawnSync('security', ['delete-generic-password', '-s', SERVICE_NAME, '-a', key], {
      timeout: 5000,
      env: sanitizeEnv(),
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

// Try Linux secret-tool
async function linuxStore(key: string, value: string): Promise<boolean> {
  try {
    const r = spawnSync(
      'secret-tool',
      ['store', '--label', `${SERVICE_NAME}:${key}`, 'service', SERVICE_NAME, 'key', key],
      {
        timeout: 5000,
        input: value,
        encoding: 'utf-8',
        env: sanitizeEnv(),
      },
    );
    return r.status === 0;
  } catch {
    return false;
  }
}

async function linuxLoad(key: string): Promise<string | null> {
  try {
    const r = spawnSync('secret-tool', ['lookup', 'service', SERVICE_NAME, 'key', key], {
      timeout: 5000,
      encoding: 'utf-8',
      env: sanitizeEnv(),
    });
    if (r.status === 0) return (r.stdout || '').trim();
    return null;
  } catch {
    return null;
  }
}

async function linuxRemove(key: string): Promise<boolean> {
  try {
    const r = spawnSync('secret-tool', ['clear', 'service', SERVICE_NAME, 'key', key], {
      timeout: 5000,
      env: sanitizeEnv(),
    });
    return r.status === 0;
  } catch {
    return false;
  }
}

// File-based fallback, used only when no OS keychain backend is available.
// The credential file is AES-256-GCM encrypted with a locally generated
// wrapping key (secrets/.file-key, 0600). This protects against accidental
// plaintext exposure (backups, sharing, casual reads by other users); it
// does NOT protect against a same-user process that can read both files —
// that requires the OS keychain backends above.
interface EncryptedFileStore {
  v: 1;
  alg: 'aes-256-gcm';
  iv: string;
  tag: string;
  data: string;
}

type FileStoreFormat = 'encrypted' | 'legacy-plaintext' | 'empty';

function getFileKeyPath(): string {
  return path.join(getCodeThonHome(), 'secrets', '.file-key');
}

function ensureHomeDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function getFileKey(): Buffer {
  const keyPath = getFileKeyPath();
  ensureHomeDir(path.dirname(keyPath));
  if (fs.existsSync(keyPath)) {
    const key = Buffer.from(fs.readFileSync(keyPath, 'utf-8').trim(), 'base64');
    if (key.length === 32) return key;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(keyPath, key.toString('base64'), { mode: 0o600 });
  try {
    fs.chmodSync(keyPath, 0o600);
  } catch {
    /* Windows ACLs ignore POSIX modes */
  }
  return key;
}

function encryptStore(store: Record<string, string>): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getFileKey(), iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(store), 'utf-8'), cipher.final()]);
  const envelope: EncryptedFileStore = {
    v: 1,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
  return JSON.stringify(envelope, null, 2);
}

function decryptStore(envelope: EncryptedFileStore): Record<string, string> | null {
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', getFileKey(), Buffer.from(envelope.iv, 'base64'));
    decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
    const plaintext = Buffer.concat([decipher.update(Buffer.from(envelope.data, 'base64')), decipher.final()]).toString(
      'utf-8',
    );
    return JSON.parse(plaintext) as Record<string, string>;
  } catch {
    return null;
  }
}

function readFileStore(): { store: Record<string, string>; format: FileStoreFormat } {
  const credPath = getCredPath();
  if (!fs.existsSync(credPath)) return { store: {}, format: 'empty' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(credPath, 'utf-8'));
  } catch {
    console.error(`[codethon] warning: corrupt credential file at ${credPath}; ignoring it`);
    return { store: {}, format: 'empty' };
  }
  if (parsed && typeof parsed === 'object' && (parsed as EncryptedFileStore).alg === 'aes-256-gcm') {
    const store = decryptStore(parsed as EncryptedFileStore);
    if (!store) {
      console.error(`[codethon] warning: cannot decrypt credential file at ${credPath}; ignoring it`);
      return { store: {}, format: 'empty' };
    }
    return { store, format: 'encrypted' };
  }
  const store: Record<string, string> = {};
  if (parsed && typeof parsed === 'object') {
    for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof v === 'string') store[k] = v;
    }
  }
  return { store, format: 'legacy-plaintext' };
}

function saveFileStore(store: Record<string, string>): void {
  const credPath = getCredPath();
  ensureHomeDir(path.dirname(credPath));
  fs.writeFileSync(credPath, encryptStore(store), { mode: 0o600 });
  try {
    fs.chmodSync(credPath, 0o600);
  } catch {
    /* Windows ACLs ignore POSIX modes */
  }
}

function fileStore(key: string, value: string): void {
  const { store } = readFileStore();
  store[key] = value;
  saveFileStore(store);
}

function fileRemove(key: string): void {
  const credPath = getCredPath();
  const { store } = readFileStore();
  if (!(key in store)) return;
  delete store[key];
  if (Object.keys(store).length === 0) {
    try {
      fs.unlinkSync(credPath);
    } catch {
      /* ignore */
    }
  } else {
    saveFileStore(store);
  }
}

/** Remove one key from a legacy plaintext credential file. Returns true if a plaintext entry was removed. */
function removeLegacyPlaintextKey(key: string): boolean {
  const { store, format } = readFileStore();
  if (format !== 'legacy-plaintext' || !(key in store)) return false;
  delete store[key];
  const credPath = getCredPath();
  if (Object.keys(store).length === 0) {
    try {
      fs.unlinkSync(credPath);
    } catch {
      /* ignore */
    }
  } else {
    ensureHomeDir(path.dirname(credPath));
    fs.writeFileSync(credPath, JSON.stringify(store, null, 2), { mode: 0o600 });
  }
  return true;
}

// Detect best available backend
let backend: 'dpapi' | 'keychain' | 'file' = 'file';
let backendName = '';

async function detectBackend(): Promise<void> {
  if (process.platform === 'darwin') {
    // Check if security CLI is available
    try {
      const r = spawnSync('which', ['security'], { timeout: 3000, env: sanitizeEnv() });
      if (r.status === 0) {
        backend = 'keychain';
        backendName = 'macOS Keychain';
        return;
      }
    } catch {
      /* fall through */
    }
  } else if (process.platform === 'win32') {
    backend = 'dpapi';
    backendName = 'Windows Data Protection API';
    return;
  } else {
    // Linux
    try {
      const r = spawnSync('which', ['secret-tool'], { timeout: 3000, env: sanitizeEnv() });
      if (r.status === 0) {
        backend = 'keychain';
        backendName = 'Secret Service (libsecret)';
        return;
      }
    } catch {
      /* fall through */
    }
  }

  backend = 'file';
  backendName = 'encrypted local file (no OS keychain available)';
}

async function storeInOsBackend(key: string, value: string): Promise<boolean> {
  if (backend === 'dpapi') return winStore(key, value);
  if (backend === 'keychain') {
    return process.platform === 'darwin' ? macStore(key, value) : linuxStore(key, value);
  }
  return false;
}

export async function storeSecret(key: string, value: string): Promise<void> {
  await detectBackend();

  if (await storeInOsBackend(key, value)) {
    // OS backend is the only copy from now on; drop any legacy plaintext entry.
    removeLegacyPlaintextKey(key);
    return;
  }

  console.error('[codethon] warning: no OS keychain available; storing credential in encrypted local fallback file');
  fileStore(key, value);
}

export async function loadSecret(key: string): Promise<string | null> {
  await detectBackend();

  if (backend === 'dpapi') {
    const val = await winLoad(key);
    if (val) return val;
  }

  if (backend === 'keychain') {
    let val: string | null = null;
    if (process.platform === 'darwin') val = await macLoad(key);
    else val = await linuxLoad(key);
    if (val) return val;
  }

  const { store, format } = readFileStore();
  const val = store[key] || null;
  if (val && format === 'legacy-plaintext') {
    // Migrate legacy plaintext credentials without losing them: re-store to
    // the OS backend (or re-encrypt the file fallback) and drop the plaintext.
    if (backend === 'file') {
      saveFileStore(store);
    } else if (await storeInOsBackend(key, val)) {
      removeLegacyPlaintextKey(key);
    }
  }
  return val;
}

export async function removeSecret(key: string): Promise<void> {
  await detectBackend();

  if (backend === 'dpapi') {
    await winRemove(key);
  }

  if (backend === 'keychain') {
    if (process.platform === 'darwin') await macRemove(key);
    else await linuxRemove(key);
  }

  fileRemove(key);
}

export async function clearAllSecrets(): Promise<void> {
  // Include any keys present in the local file store, not just known keys.
  const keys = new Set<string>(KNOWN_SECRET_KEYS);
  for (const key of Object.keys(readFileStore().store)) keys.add(key);

  for (const key of keys) {
    await removeSecret(key);
  }

  const credPath = getCredPath();
  try {
    if (fs.existsSync(credPath)) fs.unlinkSync(credPath);
  } catch {
    /* ignore */
  }
}

export async function hydrateKnownSecrets(): Promise<void> {
  for (const key of KNOWN_SECRET_KEYS) {
    if (process.env[key]) continue;
    const value = await loadSecret(key);
    if (value) {
      process.env[key] = value;
    }
  }
}

export function getSecretBackendName(): string {
  if (backendName) return backendName;
  if (process.platform === 'win32') return 'Windows Data Protection API';
  if (process.platform === 'darwin') return 'macOS Keychain or file fallback';
  if (process.platform === 'linux') return 'Secret Service or file fallback';
  return 'file-based storage';
}

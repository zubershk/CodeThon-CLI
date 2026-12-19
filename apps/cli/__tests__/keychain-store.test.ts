import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSecret, removeSecret, storeSecret } from '../src/utils/keychain';

// Unique key per run: on macOS the backend is the REAL login keychain,
// shared across suite runs on the same runner (CI now runs the suite
// twice per job — Test step + prepack gate). A fixed key collided with
// the legacy-migration test's leftover entry ('add-generic-password'
// refuses duplicates, so the stale value won on re-run).
const TEST_KEY = `OPENAI_API_KEY_TEST_${crypto.randomBytes(6).toString('hex')}`;

const originalHome = process.env.CODETHON_HOME;
let home = '';

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-keychain-'));
  process.env.CODETHON_HOME = home;
});

afterEach(() => {
  if (originalHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = originalHome;
  fs.rmSync(home, { recursive: true, force: true });
});

function credFile(): string {
  return path.join(home, 'credentials.json');
}

function expectNoPlaintextSecret(secret: string): void {
  if (fs.existsSync(credFile())) {
    expect(fs.readFileSync(credFile(), 'utf-8')).not.toContain(secret);
  }
}

// These tests exercise the REAL OS backend: on Windows each operation can
// spawn PowerShell (DPAPI) with its own multi-second budget, and CI runners
// are slow/loaded. The default 5s test timeout is too tight for that
// (observed timing out on vitest 5's runner); the logic itself is fast.
const REAL_BACKEND_TIMEOUT = 30_000;

describe('credential storage', () => {
  it(
    'round-trips through store/load without leaving plaintext credentials on disk',
    async () => {
      await storeSecret(TEST_KEY, 'sk-test-roundtrip-1234567890');
      expectNoPlaintextSecret('sk-test-roundtrip-1234567890');

      await expect(loadSecret(TEST_KEY)).resolves.toBe('sk-test-roundtrip-1234567890');

      await removeSecret(TEST_KEY);
      await expect(loadSecret(TEST_KEY)).resolves.toBeNull();
    },
    REAL_BACKEND_TIMEOUT,
  );

  it(
    'migrates legacy plaintext credentials without losing them',
    async () => {
      fs.writeFileSync(credFile(), JSON.stringify({ [TEST_KEY]: 'sk-legacy-1234567890' }), 'utf-8');

      await expect(loadSecret(TEST_KEY)).resolves.toBe('sk-legacy-1234567890');

      // Explicit re-store migrates regardless of OS backend availability:
      // OS keychain on success, encrypted file fallback otherwise.
      await storeSecret(TEST_KEY, 'sk-legacy-1234567890');
      expectNoPlaintextSecret('sk-legacy-1234567890');
      await expect(loadSecret(TEST_KEY)).resolves.toBe('sk-legacy-1234567890');

      await removeSecret(TEST_KEY);
    },
    REAL_BACKEND_TIMEOUT,
  );
});

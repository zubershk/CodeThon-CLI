import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadSecret, removeSecret, storeSecret } from '../src/utils/keychain';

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

describe('credential storage', () => {
  it('round-trips through store/load without leaving plaintext credentials on disk', async () => {
    await storeSecret('OPENAI_API_KEY', 'sk-test-roundtrip-1234567890');
    expectNoPlaintextSecret('sk-test-roundtrip-1234567890');

    await expect(loadSecret('OPENAI_API_KEY')).resolves.toBe('sk-test-roundtrip-1234567890');

    await removeSecret('OPENAI_API_KEY');
    await expect(loadSecret('OPENAI_API_KEY')).resolves.toBeNull();
  });

  it('migrates legacy plaintext credentials without losing them', async () => {
    fs.writeFileSync(credFile(), JSON.stringify({ OPENAI_API_KEY: 'sk-legacy-1234567890' }), 'utf-8');

    await expect(loadSecret('OPENAI_API_KEY')).resolves.toBe('sk-legacy-1234567890');

    // Explicit re-store migrates regardless of OS backend availability:
    // OS keychain on success, encrypted file fallback otherwise.
    await storeSecret('OPENAI_API_KEY', 'sk-legacy-1234567890');
    expectNoPlaintextSecret('sk-legacy-1234567890');
    await expect(loadSecret('OPENAI_API_KEY')).resolves.toBe('sk-legacy-1234567890');
  });
});

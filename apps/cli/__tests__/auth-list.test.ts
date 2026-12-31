import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authListCommand } from '../src/commands/auth';

/**
 * `ct auth list` copy: with nothing configured, the overview must not
 * imply the user chose the active provider (it is the default), which
 * was confusing on first run.
 */

const PROVIDER_ENV_VARS = [
  'NVIDIA_API_KEY',
  'OPENAI_API_KEY',
  'ANTHROPIC_API_KEY',
  'GROQ_API_KEY',
  'DEEPSEEK_API_KEY',
  'TOGETHER_API_KEY',
];

let home = '';
const savedHome = process.env.CODETHON_HOME;
const savedEnv = new Map<string, string | undefined>();

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-authlist-'));
  process.env.CODETHON_HOME = home;
  // A developer machine may have real keys exported; isolate from them.
  for (const name of PROVIDER_ENV_VARS) {
    savedEnv.set(name, process.env[name]);
    delete process.env[name];
  }
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = savedHome;
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  fs.rmSync(home, { recursive: true, force: true });
});

async function capturedAuthList(): Promise<string> {
  const chunks: string[] = [];
  const logSpy = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    chunks.push(args.map(String).join(' '));
  });
  const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  }) as never);
  try {
    await authListCommand();
  } finally {
    logSpy.mockRestore();
    writeSpy.mockRestore();
  }
  return chunks.join('\n');
}

describe('ct auth list copy', () => {
  it('with no credentials, says none are set instead of implying a user choice', async () => {
    const text = await capturedAuthList();
    expect(text).toContain('No credentials for the active provider');
    expect(text).not.toContain('A provider is selected');
    // The actionable hint stays.
    expect(text).toContain('ct auth add');
  });
});

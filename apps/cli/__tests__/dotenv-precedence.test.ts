import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadDotenv } from '../src/utils/dotenv';

const tempDirs: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-dotenv-'));
  tempDirs.push(dir);
  return dir;
}

function write(dir: string, file: string, content: string): void {
  fs.writeFileSync(path.join(dir, file), content, 'utf-8');
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('loadDotenv precedence (#282)', () => {
  it('never overrides the real process environment', () => {
    const dir = tempDir();
    write(dir, '.env', 'OPENAI_API_KEY=from-dotenv\nONLY_DOTENV=yes\n');
    const env: NodeJS.ProcessEnv = { OPENAI_API_KEY: 'from-shell' };
    loadDotenv(dir, env);
    expect(env.OPENAI_API_KEY).toBe('from-shell');
    expect(env.ONLY_DOTENV).toBe('yes');
  });

  it('layers .env.local over .env but under the shell', () => {
    const dir = tempDir();
    write(dir, '.env', 'A=env\nB=env\nC=env\n');
    write(dir, '.env.local', 'B=local\nC=local\n');
    const env: NodeJS.ProcessEnv = { C: 'shell' };
    loadDotenv(dir, env);
    expect(env).toMatchObject({ A: 'env', B: 'local', C: 'shell' });
  });

  it('is a no-op when no dotfiles exist', () => {
    const env: NodeJS.ProcessEnv = {};
    loadDotenv(tempDir(), env);
    expect(env).toEqual({});
  });

  it('parses comments, quotes and trailing hashes like dotenv', () => {
    const dir = tempDir();
    write(dir, '.env', '# comment\nQUOTED="a b"\nHASH=value # trailing\n');
    const env: NodeJS.ProcessEnv = {};
    loadDotenv(dir, env);
    expect(env.QUOTED).toBe('a b');
    expect(env.HASH).toBe('value');
  });
});

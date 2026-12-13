import { describe, it, expect } from 'vitest';
import { sanitizeEnv, resolveBin } from '../src/utils/env';

describe('sanitizeEnv', () => {
  it('should keep essential vars', () => {
    const orig = { ...process.env };
    process.env.PATH = '/usr/bin';
    process.env.HOME = '/home/user';
    const safe = sanitizeEnv();
    expect(safe.PATH).toBe('/usr/bin');
    expect(safe.HOME).toBe('/home/user');
    Object.assign(process.env, orig);
  });

  it('should strip sensitive vars', () => {
    const orig = { ...process.env };
    process.env.OPENAI_API_KEY = 'sk-1234567890abcdef';
    process.env.SECRET_TOKEN = 'super-secret';
    process.env.AWS_SECRET_ACCESS_KEY = 'dontleakme';
    const safe = sanitizeEnv();
    expect(safe.OPENAI_API_KEY).toBeUndefined();
    expect(safe.SECRET_TOKEN).toBeUndefined();
    expect(safe.AWS_SECRET_ACCESS_KEY).toBeUndefined();
    Object.assign(process.env, orig);
  });

  it('should keep only allowlisted vars, not arbitrary custom vars', () => {
    const orig = { ...process.env };
    process.env.MY_APP_NAME = 'CodeThon';
    process.env.NODE_ENV = 'test';
    const safe = sanitizeEnv();
    expect(safe.MY_APP_NAME).toBeUndefined();
    expect(safe.NODE_ENV).toBe('test');
    delete process.env.MY_APP_NAME;
    Object.assign(process.env, orig);
  });

  it('should strip suffix/prefixed secrets and loader-injection vars', () => {
    const leaked = [
      'GITHUB_TOKEN',
      'GH_TOKEN',
      'NPM_TOKEN',
      'VERCEL_TOKEN',
      'STRIPE_SECRET_KEY',
      'APP_PASSWORD',
      'DATABASE_URL',
      'POSTGRES_URL',
      'GOOGLE_APPLICATION_CREDENTIALS',
      'AWS_SESSION_TOKEN',
      'CODETHON_OPENAI_KEY',
      'CODETHON_NVIDIA_KEY',
      'CODETHON_OPENAI_API_KEY',
      'NODE_OPTIONS',
      'NODE_PATH',
      'LD_PRELOAD',
      'DYLD_INSERT_LIBRARIES',
      'PYTHONPATH',
    ];
    try {
      for (const key of leaked) process.env[key] = 'should-not-leak';
      const safe = sanitizeEnv();
      for (const key of leaked) {
        expect(safe[key], key).toBeUndefined();
      }
    } finally {
      for (const key of leaked) delete process.env[key];
    }
  });

  it('should keep platform/system vars children need', () => {
    const orig = { ...process.env };
    try {
      process.env.TEMP = '/tmp-x';
      process.env.LANG = 'en_US.UTF-8';
      process.env.LC_ALL = 'en_US.UTF-8';
      process.env.NPM_PACKAGE_NAME = 'demo';
      const safe = sanitizeEnv();
      expect(safe.TEMP).toBe('/tmp-x');
      expect(safe.LANG).toBe('en_US.UTF-8');
      expect(safe.LC_ALL).toBe('en_US.UTF-8');
      expect(safe.NPM_PACKAGE_NAME).toBe('demo');
    } finally {
      // Object.assign cannot delete keys that were absent in orig (e.g. TEMP
      // on Linux CI); leaked entries would poison later files' setup
      // (os.tmpdir() honours TEMP), so delete explicitly first.
      delete process.env.TEMP;
      delete process.env.LC_ALL;
      delete process.env.NPM_PACKAGE_NAME;
      Object.assign(process.env, orig);
    }
    expect(process.env.TEMP).toBe(orig.TEMP);
    expect(process.env.NPM_PACKAGE_NAME).toBe(orig.NPM_PACKAGE_NAME);
  });
});

describe('resolveBin', () => {
  const origPlatform = process.platform;

  it('should append .cmd for known wrappers on win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(resolveBin('npm')).toBe('npm.cmd');
    expect(resolveBin('npx')).toBe('npx.cmd');
    expect(resolveBin('pnpm')).toBe('pnpm.cmd');
    Object.defineProperty(process, 'platform', { value: origPlatform });
  });

  it('should not append .cmd for native exes on win32', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(resolveBin('node')).toBe('node');
    expect(resolveBin('git')).toBe('git');
    Object.defineProperty(process, 'platform', { value: origPlatform });
  });

  it('should return bin as-is on non-windows', () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(resolveBin('npm')).toBe('npm');
    expect(resolveBin('node')).toBe('node');
    Object.defineProperty(process, 'platform', { value: origPlatform });
  });
});

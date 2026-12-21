import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  configCommand,
  configGetCommand,
  configSetCommand,
  configValidateCommand,
  dottedGet,
  dottedSet,
  parseConfigValue,
  validateConfigKey,
} from '../src/commands/config';

const tempDirs: string[] = [];
let home = '';
let project = '';

function tempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
}

beforeEach(() => {
  home = tempDir('codethon-config-home-');
  project = tempDir('codethon-config-project-');
});

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

describe('config helpers (#289)', () => {
  it('dotted get/set nests objects', () => {
    const obj: Record<string, unknown> = {};
    dottedSet(obj, 'permissions.write_file', 'deny');
    expect(obj).toEqual({ permissions: { write_file: 'deny' } });
    expect(dottedGet(obj, 'permissions.write_file')).toBe('deny');
    expect(dottedGet(obj, 'permissions.missing.deep')).toBeUndefined();
  });

  it('parses values as JSON when possible, else string', () => {
    expect(parseConfigValue('5')).toBe(5);
    expect(parseConfigValue('true')).toBe(true);
    expect(parseConfigValue('{"a":1}')).toEqual({ a: 1 });
    expect(parseConfigValue('allow')).toBe('allow');
    expect(parseConfigValue('"quoted"')).toBe('quoted');
  });

  it('validates known keys and allows unknown ones', () => {
    expect(validateConfigKey('theme', 'dracula')).toBeNull();
    expect(validateConfigKey('theme', 5)).toContain('string');
    expect(validateConfigKey('compaction.bufferPercent', 10)).toBeNull();
    expect(validateConfigKey('compaction.bufferPercent', 99)).toContain('between 5 and 50');
    expect(validateConfigKey('permissions', { write_file: 'deny' })).toBeNull();
    expect(validateConfigKey('permissions', 'nope')).toContain('object or array');
    expect(validateConfigKey('permissions.write_file', 'ask')).toBeNull();
    expect(validateConfigKey('permissions.write_file', 'sometimes')).toContain('allow');
    expect(validateConfigKey('someFutureKey', { anything: true })).toBeNull();
  });
});

describe('ct config get (#289)', () => {
  it('returns the merged effective value and sources', () => {
    writeJson(path.join(home, 'codethon.jsonc'), { theme: 'dracula', permissions: { write_file: 'deny' } });
    writeJson(path.join(project, '.codethon', 'codethon.jsonc'), { permissions: { write_file: 'ask' } });

    const result = configGetCommand('permissions.write_file', { homeDir: home, cwd: project });
    expect(result.success).toBe(true);
    expect(result.data?.value).toBe('ask');

    const full = configGetCommand(undefined, { homeDir: home, cwd: project, sources: true });
    expect(full.success).toBe(true);
    const sources = full.data?.sources as string[];
    expect(sources.length).toBe(2);
    expect(full.data?.config).toMatchObject({ theme: 'dracula', permissions: { write_file: 'ask' } });
  });

  it('fails for an unset key', () => {
    const result = configGetCommand('nope.deep', { homeDir: home, cwd: project });
    expect(result.success).toBe(false);
  });
});

describe('ct config set (#289)', () => {
  it('creates the global file with a nested key', () => {
    const result = configSetCommand('permissions.write_file', 'deny', { homeDir: home, cwd: project });
    expect(result.success).toBe(true);
    const file = path.join(home, 'codethon.jsonc');
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ permissions: { write_file: 'deny' } });
  });

  it('merges into an existing file and writes the project scope on request', () => {
    writeJson(path.join(home, 'codethon.jsonc'), { theme: 'dracula' });
    configSetCommand('compaction.bufferPercent', '20', { homeDir: home, cwd: project });
    expect(JSON.parse(fs.readFileSync(path.join(home, 'codethon.jsonc'), 'utf-8'))).toEqual({
      theme: 'dracula',
      compaction: { bufferPercent: 20 },
    });

    configSetCommand('toolOutput.maxChars', '4096', { homeDir: home, cwd: project, project: true });
    const projectFile = path.join(project, '.codethon', 'codethon.jsonc');
    expect(JSON.parse(fs.readFileSync(projectFile, 'utf-8'))).toEqual({ toolOutput: { maxChars: 4096 } });
  });

  it('refuses to rewrite a file with comments unless forced', () => {
    const file = path.join(home, 'codethon.jsonc');
    fs.writeFileSync(file, '{\n  // keep me\n  "theme": "dracula"\n}\n');
    const refused = configSetCommand('theme', 'nord', { homeDir: home, cwd: project });
    expect(refused.success).toBe(false);
    expect(fs.readFileSync(file, 'utf-8')).toContain('// keep me');

    const forced = configSetCommand('theme', 'nord', { homeDir: home, cwd: project, force: true });
    expect(forced.success).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf-8'))).toEqual({ theme: 'nord' });
  });

  it('rejects invalid values', () => {
    const result = configSetCommand('compaction.bufferPercent', '99', { homeDir: home, cwd: project });
    expect(result.success).toBe(false);
    expect(fs.existsSync(path.join(home, 'codethon.jsonc'))).toBe(false);
  });

  it('reports the effective value after writing', () => {
    const result = configSetCommand('theme', 'nord', { homeDir: home, cwd: project });
    expect(result.success).toBe(true);
    expect(result.data?.effective).toBe('nord');
  });

  it('warns when a nearer layer shadows the written value', () => {
    writeJson(path.join(project, '.codethon', 'codethon.jsonc'), { theme: 'dracula' });
    const result = configSetCommand('theme', 'nord', { homeDir: home, cwd: project });
    expect(result.success).toBe(true);
    expect(result.data?.effective).toBe('dracula');
  });
});

describe('ct config validate (#289)', () => {
  it('passes for valid files', () => {
    writeJson(path.join(home, 'codethon.jsonc'), { theme: 'dracula', compaction: { bufferPercent: 10 } });
    expect(configValidateCommand({ homeDir: home, cwd: project, validateProvider: () => ({ ok: true }) }).success).toBe(
      true,
    );
  });

  it('reports malformed JSONC and schema violations', () => {
    fs.writeFileSync(path.join(home, 'codethon.jsonc'), '{not jsonc');
    const malformed = configValidateCommand({ homeDir: home, cwd: project, validateProvider: () => ({ ok: true }) });
    expect(malformed.success).toBe(false);

    fs.writeFileSync(path.join(home, 'codethon.jsonc'), JSON.stringify({ compaction: { bufferPercent: 99 } }));
    const invalid = configValidateCommand({ homeDir: home, cwd: project, validateProvider: () => ({ ok: true }) });
    expect(invalid.success).toBe(false);
    const problems = invalid.data?.problems as string[];
    expect(problems[0]).toContain('between 5 and 50');
  });

  it('reports provider config problems too', () => {
    const result = configValidateCommand({
      homeDir: home,
      cwd: project,
      validateProvider: () => ({ ok: false, message: 'No API key for nvidia.' }),
    });
    expect(result.success).toBe(false);
    expect(result.message).toContain('No API key');
  });
});

describe('config dispatcher (#289)', () => {
  it('routes subcommands and rejects unknown ones', async () => {
    expect(
      (await configCommand(['validate'], { homeDir: home, cwd: project, validateProvider: () => ({ ok: true }) }))
        .success,
    ).toBe(true);
    expect((await configCommand(['set', 'theme'], { homeDir: home, cwd: project })).success).toBe(false);
    expect((await configCommand(['bogus'], { homeDir: home, cwd: project })).success).toBe(false);
  });
});

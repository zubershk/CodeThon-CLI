import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it } from 'vitest';
import { getCodeThonHome } from '../src/utils/home';
import { getConfigPath, getProjectsDir, getSessionProjectId, setSessionProjectId } from '../src/utils/config';

const originalHome = process.env.CODETHON_HOME;

afterEach(() => {
  if (originalHome === undefined) delete process.env.CODETHON_HOME;
  else process.env.CODETHON_HOME = originalHome;
});

describe('getCodeThonHome', () => {
  it('defaults to ~/.codethon when CODETHON_HOME is unset', () => {
    delete process.env.CODETHON_HOME;
    expect(getCodeThonHome()).toBe(path.join(os.homedir(), '.codethon'));
  });

  it('respects the CODETHON_HOME override', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-home-'));
    process.env.CODETHON_HOME = tmp;
    expect(getCodeThonHome()).toBe(path.resolve(tmp));
    expect(getConfigPath()).toBe(path.resolve(tmp));
    expect(getProjectsDir()).toBe(path.join(path.resolve(tmp), 'projects'));
  });

  it('treats a blank override as unset', () => {
    process.env.CODETHON_HOME = '   ';
    expect(getCodeThonHome()).toBe(path.join(os.homedir(), '.codethon'));
  });

  it('stores session mappings under the override home, not the real one', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-home-'));
    process.env.CODETHON_HOME = tmp;
    setSessionProjectId('proj-test-123', '/fake/repo-root');
    expect(getSessionProjectId('/fake/repo-root')).toBe('proj-test-123');
    expect(fs.existsSync(path.join(tmp, 'sessions.json'))).toBe(true);
  });
});

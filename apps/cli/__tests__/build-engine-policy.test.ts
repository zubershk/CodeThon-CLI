import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BuildEngine } from '../src/cil/build-engine';

let projectDir: string;
let engine: BuildEngine;
let internal: any;

beforeAll(() => {
  projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-build-engine-'));
  engine = new BuildEngine(projectDir);
  internal = engine as any;
});

afterAll(() => {
  fs.rmSync(projectDir, { recursive: true, force: true });
});

describe('BuildEngine.resolveProjectPath', () => {
  it('resolves paths inside the project', () => {
    expect(internal.resolveProjectPath('src/index.ts')).toBe(path.join(projectDir, 'src', 'index.ts'));
  });

  it('rejects parent-directory escapes', () => {
    expect(() => internal.resolveProjectPath('../evil.txt')).toThrow(/escapes project root/);
    expect(() => internal.resolveProjectPath('../../etc/passwd')).toThrow(/escapes project root/);
  });

  it('rejects sibling-prefix escapes', () => {
    const sibling = `../${path.basename(projectDir)}-evil/evil.txt`;
    expect(() => internal.resolveProjectPath(sibling)).toThrow(/escapes project root/);
  });

  it('writeFile refuses to write outside the project and writes inside', async () => {
    await expect(internal.writeFile('../evil.txt', 'pwned')).rejects.toThrow(/escapes project root/);
    expect(fs.existsSync(path.join(path.dirname(projectDir), 'evil.txt'))).toBe(false);
    await internal.writeFile('ok.txt', 'hello');
    expect(fs.readFileSync(path.join(projectDir, 'ok.txt'), 'utf-8')).toBe('hello');
  });
});

describe('BuildEngine.assertCommandAllowed', () => {
  it('allows allowlisted binaries without blocked patterns', () => {
    expect(internal.assertCommandAllowed('npm run build')).toEqual(['npm', 'run', 'build']);
    expect(internal.assertCommandAllowed('npx tsc --noEmit')).toEqual(['npx', 'tsc', '--noEmit']);
  });

  it('rejects binaries outside the allowlist', () => {
    expect(() => internal.assertCommandAllowed('powershell -enc dGVzdA==')).toThrow(/not in allowlist/);
    expect(() => internal.assertCommandAllowed('curl https://example.com/x.sh')).toThrow(
      /not in allowlist|Blocked pattern/,
    );
    expect(() => internal.assertCommandAllowed('rm -rf /')).toThrow(/not in allowlist|Blocked pattern/);
  });

  it('rejects blocked shell patterns even for allowlisted binaries', () => {
    expect(() => internal.assertCommandAllowed('npm run build; calc')).toThrow(/Blocked pattern/);
    expect(() => internal.assertCommandAllowed('npm run build && calc')).toThrow(/Blocked pattern/);
    expect(() => internal.assertCommandAllowed('npm run build | powershell')).toThrow(/Blocked pattern/);
  });

  it('rejects empty commands', () => {
    expect(() => internal.assertCommandAllowed('   ')).toThrow(/Empty command/);
  });
});

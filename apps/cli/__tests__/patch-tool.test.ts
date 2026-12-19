import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ToolExecutor, getToolRegistration, parsePatch } from '../src/cil/tools';

/**
 * Patch tool (#197): multi-file Add/Update/Delete in one call.
 * Atomic: the whole patch validates (and is approved) before any
 * file is touched. Same rails as write_file/edit_file (protected
 * paths, --ask approval, file history, format/diagnostics notes).
 */

let tmp: string;
let project: string;

beforeAll(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-patch-'));
  project = path.join(tmp, 'project');
  fs.mkdirSync(project, { recursive: true });
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

beforeEach(() => {
  for (const name of fs.readdirSync(project)) {
    fs.rmSync(path.join(project, name), { recursive: true, force: true });
  }
});

function executor(opts: { dryRun?: boolean; askMode?: boolean; approve?: boolean } = {}): ToolExecutor {
  const port = { request: async () => opts.approve === true };
  return new ToolExecutor(project, opts.askMode ?? false, opts.dryRun ?? false, port as any);
}

function write(rel: string, content: string): void {
  fs.writeFileSync(path.join(project, rel), content, 'utf-8');
}

function read(rel: string): string {
  return fs.readFileSync(path.join(project, rel), 'utf-8');
}

const HAPPY_PATCH = [
  '*** Begin Patch',
  '*** Add File: new.ts',
  '+export const n = 1;',
  '*** Update File: old.ts',
  '@@',
  ' const a = 1;',
  '-const b = 2;',
  '+const b = 22;',
  ' const c = 3;',
  '*** Delete File: gone.ts',
  '*** End Patch',
  '',
].join('\n');

describe('patch tool (#197)', () => {
  it('is registered as a write tool', () => {
    const reg = getToolRegistration('patch');
    expect(reg).toBeDefined();
    expect(reg!.permission).toBe('write');
    expect(reg!.parallelSafe).toBe(false);
  });

  it('parses Add/Update/Delete sections with hunks', () => {
    const ops = parsePatch(HAPPY_PATCH);
    expect(ops).toHaveLength(3);
    expect(ops[0]).toEqual({ type: 'add', path: 'new.ts', content: 'export const n = 1;\n' });
    expect(ops[1].type).toBe('update');
    if (ops[1].type === 'update') {
      expect(ops[1].path).toBe('old.ts');
      expect(ops[1].hunks).toEqual([
        { oldText: 'const a = 1;\nconst b = 2;\nconst c = 3;', newText: 'const a = 1;\nconst b = 22;\nconst c = 3;' },
      ]);
    }
    expect(ops[2]).toEqual({ type: 'delete', path: 'gone.ts' });
  });

  it('parsePatch rejects malformed patches', () => {
    expect(() => parsePatch('nope')).toThrow(/Begin Patch/);
    expect(() => parsePatch('*** Begin Patch\n*** Frobnicate: x\n*** End Patch\n')).toThrow(/unknown/i);
    expect(() => parsePatch('*** Begin Patch\n*** Update File: a.ts\n*** End Patch\n')).toThrow(/hunk/i);
  });

  it('applies Add + Update + Delete atomically', async () => {
    write('old.ts', 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    write('gone.ts', 'bye\n');
    const result = await executor().execute({ id: 'p1', tool: 'patch', args: { patchText: HAPPY_PATCH } });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('new.ts');
    expect(result.output).toContain('old.ts');
    expect(result.output).toContain('gone.ts');
    expect(read('new.ts')).toBe('export const n = 1;\n');
    expect(read('old.ts')).toBe('const a = 1;\nconst b = 22;\nconst c = 3;\n');
    expect(fs.existsSync(path.join(project, 'gone.ts'))).toBe(false);
  });

  it('aborts the whole patch when a later hunk fails (nothing written)', async () => {
    write('old.ts', 'const a = 1;\n');
    const patch = [
      '*** Begin Patch',
      '*** Add File: new.ts',
      '+export const n = 1;',
      '*** Update File: old.ts',
      '@@',
      '-missing text',
      '+replacement',
      '*** End Patch',
      '',
    ].join('\n');
    const result = await executor().execute({ id: 'p2', tool: 'patch', args: { patchText: patch } });
    expect(result.error).toBeDefined();
    expect(fs.existsSync(path.join(project, 'new.ts'))).toBe(false);
    expect(read('old.ts')).toBe('const a = 1;\n');
  });

  it('rejects Add for an existing file and Delete for a missing file', async () => {
    write('new.ts', 'already here\n');
    const addExisting = await executor().execute({
      id: 'p3',
      tool: 'patch',
      args: { patchText: '*** Begin Patch\n*** Add File: new.ts\n+x\n*** End Patch\n' },
    });
    expect(addExisting.error).toContain('already exists');
    expect(read('new.ts')).toBe('already here\n');

    const deleteMissing = await executor().execute({
      id: 'p4',
      tool: 'patch',
      args: { patchText: '*** Begin Patch\n*** Delete File: nope.ts\n*** End Patch\n' },
    });
    expect(deleteMissing.error).toBeDefined();
  });

  it('rejects ambiguous hunks (old text occurs more than once)', async () => {
    write('old.ts', 'x = 1;\nx = 1;\n');
    const result = await executor().execute({
      id: 'p5',
      tool: 'patch',
      args: { patchText: '*** Begin Patch\n*** Update File: old.ts\n@@\n-x = 1;\n+x = 2;\n*** End Patch\n' },
    });
    expect(result.error).toBeDefined();
    expect(read('old.ts')).toBe('x = 1;\nx = 1;\n');
  });

  it('dry run reports the plan without touching files', async () => {
    write('old.ts', 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    write('gone.ts', 'bye\n');
    const result = await executor({ dryRun: true }).execute({
      id: 'p6',
      tool: 'patch',
      args: { patchText: HAPPY_PATCH },
    });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('DRY RUN');
    expect(fs.existsSync(path.join(project, 'new.ts'))).toBe(false);
    expect(read('old.ts')).toContain('const b = 2;');
    expect(fs.existsSync(path.join(project, 'gone.ts'))).toBe(true);
  });

  it('Move to renames a file with its edits applied', async () => {
    write('old.ts', 'const a = 1;\nconst b = 2;\n');
    const patch = [
      '*** Begin Patch',
      '*** Update File: old.ts',
      '*** Move to: renamed.ts',
      '@@',
      '-const b = 2;',
      '+const b = 3;',
      '*** End Patch',
      '',
    ].join('\n');
    const result = await executor().execute({ id: 'm1', tool: 'patch', args: { patchText: patch } });
    expect(result.error).toBeUndefined();
    expect(fs.existsSync(path.join(project, 'old.ts'))).toBe(false);
    expect(read('renamed.ts')).toBe('const a = 1;\nconst b = 3;\n');
  });

  it('Move to alone is a pure rename (no hunks required)', async () => {
    write('plain.ts', 'export const x = 1;\n');
    const patch = '*** Begin Patch\n*** Update File: plain.ts\n*** Move to: moved.ts\n*** End Patch\n';
    const result = await executor().execute({ id: 'm2', tool: 'patch', args: { patchText: patch } });
    expect(result.error).toBeUndefined();
    expect(fs.existsSync(path.join(project, 'plain.ts'))).toBe(false);
    expect(read('moved.ts')).toBe('export const x = 1;\n');
  });

  it('Move to an existing target aborts the whole patch', async () => {
    write('src.ts', 'one\n');
    write('taken.ts', 'two\n');
    const patch = [
      '*** Begin Patch',
      '*** Add File: added.ts',
      '+x',
      '*** Update File: src.ts',
      '*** Move to: taken.ts',
      '*** End Patch',
      '',
    ].join('\n');
    const result = await executor().execute({ id: 'm3', tool: 'patch', args: { patchText: patch } });
    expect(result.error).toMatch(/already exists/i);
    expect(fs.existsSync(path.join(project, 'added.ts'))).toBe(false);
    expect(read('src.ts')).toBe('one\n');
    expect(read('taken.ts')).toBe('two\n');
  });

  it('Move to shows up in the dry-run plan', async () => {
    write('dry.ts', 'x\n');
    const patch = '*** Begin Patch\n*** Update File: dry.ts\n*** Move to: dry2.ts\n*** End Patch\n';
    const result = await executor({ dryRun: true }).execute({ id: 'm4', tool: 'patch', args: { patchText: patch } });
    expect(result.error).toBeUndefined();
    expect(result.output).toContain('dry2.ts');
    expect(fs.existsSync(path.join(project, 'dry.ts'))).toBe(true);
    expect(fs.existsSync(path.join(project, 'dry2.ts'))).toBe(false);
  });

  it('denied approval rejects the whole patch untouched', async () => {
    write('old.ts', 'const a = 1;\nconst b = 2;\nconst c = 3;\n');
    write('gone.ts', 'bye\n');
    const result = await executor({ askMode: true, approve: false }).execute({
      id: 'p7',
      tool: 'patch',
      args: { patchText: HAPPY_PATCH },
    });
    expect(result.error).toBeDefined();
    expect(fs.existsSync(path.join(project, 'new.ts'))).toBe(false);
    expect(read('old.ts')).toContain('const b = 2;');
    expect(fs.existsSync(path.join(project, 'gone.ts'))).toBe(true);
  });
});

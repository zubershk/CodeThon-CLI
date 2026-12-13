import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough, Writable } from 'stream';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildFileDiffApproval, MAX_DIFF_CHARS } from '../src/utils/approval';
import { ToolExecutor } from '../src/cil/tools';
import { ScrollbackPresenter, resolveDisplayContext, type DisplayContext } from '../src/tui/scrollback-presenter';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { ExecutionJournal } from '../src/journal/execution-journal';
import type { ApprovalPort, ApprovalPortRequest } from '../src/utils/approval-port';

const tempDirs: string[] = [];
let testDir = '';

beforeEach(() => {
  testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-diffs-'));
  tempDirs.push(testDir);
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

describe('buildFileDiffApproval structured payload (#161)', () => {
  it('create: newText only, no oldText', () => {
    const built = buildFileDiffApproval(path.join(testDir, 'new.txt'), 'hello\nworld');
    expect(built.diff.path).toContain('new.txt');
    expect(built.diff.newText).toBe('hello\nworld');
    expect(built.diff.oldText).toBeUndefined();
    expect(built.diff.truncated).toBeUndefined();
  });

  it('modify: old and new texts captured', () => {
    const file = path.join(testDir, 'a.txt');
    fs.writeFileSync(file, 'line one\nline two', 'utf-8');
    const built = buildFileDiffApproval(file, 'line one\nline CHANGED');
    expect(built.diff.oldText).toBe('line one\nline two');
    expect(built.diff.newText).toBe('line one\nline CHANGED');
  });

  it('caps contents at MAX_DIFF_CHARS with truncated flag', () => {
    const file = path.join(testDir, 'big.txt');
    fs.writeFileSync(file, 'o'.repeat(9000), 'utf-8');
    const built = buildFileDiffApproval(file, 'n'.repeat(9000));
    expect(built.diff.oldText?.length).toBe(MAX_DIFF_CHARS);
    expect(built.diff.newText?.length).toBe(MAX_DIFF_CHARS);
    expect(built.diff.truncated).toBe(true);
  });
});

describe('executor structured diffs (#161)', () => {
  it('write_file approval carries diff for create and edit', async () => {
    const seen: ApprovalPortRequest[] = [];
    const policy: ApprovalPort = {
      request: async (req) => {
        seen.push(req);
        return true;
      },
    };
    const executor = new ToolExecutor(testDir, true, false, policy);

    const created = await executor.execute({
      id: 'c1',
      tool: 'write_file',
      args: { path: 'made.txt', content: 'fresh content' },
    } as any);
    expect(created.error).toBeUndefined();
    expect(seen[0].diff?.newText).toBe('fresh content');
    expect(seen[0].diff?.oldText).toBeUndefined();

    const edited = await executor.execute({
      id: 'c2',
      tool: 'edit_file',
      args: { path: 'made.txt', oldString: 'fresh', newString: 'updated' },
    } as any);
    expect(edited.error).toBeUndefined();
    expect(seen[1].diff?.oldText).toBe('fresh content');
    expect(seen[1].diff?.newText).toBe('updated content');
  });
});

describe('presenter structured rendering (#161)', () => {
  it('renders +/- lines from the structured payload without a summary', () => {
    const chunks: string[] = [];
    const stdout = new Writable({
      write(chunk, _e, cb) {
        chunks.push(String(chunk));
        cb();
      },
    });
    const ctx = resolveDisplayContext({
      stdin: new PassThrough() as unknown as DisplayContext['stdin'],
      stdout: stdout as unknown as DisplayContext['stdout'],
      columns: 80,
      rows: 24,
      isTTY: false,
      env: {},
    });
    const presenter = new ScrollbackPresenter(ctx);
    presenter.renderApprovalRequest({
      id: 'a1',
      tool: 'edit_file',
      permission: 'write',
      risk: 'medium',
      targetPath: 'src/app.ts',
      description: 'Modify: app.ts',
      details: 'details',
      diff: { path: 'src/app.ts', oldText: 'const a = 1;\nconst b = 2;', newText: 'const a = 1;\nconst b = 3;' },
    });
    const text = chunks.join('');
    expect(text).toContain('- const b = 2;');
    expect(text).toContain('+ const b = 3;');
    expect(text).not.toContain('+ const a = 1;');
  });
});

describe('journal privacy (#161)', () => {
  it('APPROVAL_REQUESTED carries diff sizes/metadata, never diff contents', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-diff-journal-'));
    tempDirs.push(cwd);
    const runtime = new AgentRuntime({ cwd, command: 'execute', goal: 'demo' });
    runtime.emitApprovalRequested({
      id: 'a9',
      tool: 'write_file',
      permission: 'write',
      risk: 'high',
      targetPath: 'src/secret-ish.ts',
      description: 'Modify: secret-ish.ts',
      details: 'd',
      diff: {
        path: 'src/secret-ish.ts',
        oldText: 'TOP-SECRET-OLD-CONTENT',
        newText: 'TOP-SECRET-NEW-CONTENT',
      },
    });
    const events = ExecutionJournal.readEvents(cwd, runtime.meta.runId);
    const requested = events.find((e) => e.type === 'APPROVAL_REQUESTED');
    expect(requested).toBeDefined();
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('TOP-SECRET-OLD-CONTENT');
    expect(serialized).not.toContain('TOP-SECRET-NEW-CONTENT');
    expect((requested!.data as any).diffNewChars).toBe('TOP-SECRET-NEW-CONTENT'.length);
    expect((requested!.data as any).diffOldChars).toBe('TOP-SECRET-OLD-CONTENT'.length);
    expect((requested!.data as any).diffPath).toContain('secret-ish.ts');
  });
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { PassThrough, Writable } from 'stream';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ScrollbackPresenter,
  resolveDisplayContext,
  scrubToolMarkup,
  type DisplayContext,
} from '../src/tui/scrollback-presenter';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { ExecutionJournal } from '../src/journal/execution-journal';

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
});

function fakeContext(): { ctx: DisplayContext; output: () => string } {
  const chunks: string[] = [];
  const stdout = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(String(chunk));
      callback();
    },
  });
  const ctx = resolveDisplayContext({
    stdin: new PassThrough() as unknown as DisplayContext['stdin'],
    stdout: stdout as DisplayContext['stdout'],
    columns: 80,
    rows: 24,
    isTTY: false,
    env: {},
  });
  return { ctx, output: () => chunks.join('') };
}

describe('ScrollbackPresenter (#95)', () => {
  it('renders the execute start panel to the injected stream', () => {
    const { ctx, output } = fakeContext();
    const presenter = new ScrollbackPresenter(ctx);
    presenter.renderStart({
      goal: 'build the thing',
      model: 'gpt-4o-mini',
      sessionId: 'sess-1',
      journalPath: 'journal/path',
      askMode: false,
      dryRun: true,
    });

    const text = output();
    expect(text).toContain('build the thing');
    expect(text).toContain('gpt-4o-mini');
    expect(text).toContain('sess-1');
    expect(text).toContain('journal/path');
    expect(text).toContain('Dry Run');
    expect(text).not.toContain('\x1b[?1049');
  });

  it('renders runtime events as single scrollback lines', () => {
    const { ctx, output } = fakeContext();
    const presenter = new ScrollbackPresenter(ctx);
    presenter.renderEvent(
      {
        id: '1',
        runId: 'run-1',
        timestamp: new Date().toISOString(),
        type: 'PLAN_CREATED',
        message: 'Planning step 1',
      } as any,
      Date.now(),
    );

    const text = output();
    expect(text).toContain('plan created');
    expect(text).toContain('Planning step 1');
    expect(text).not.toContain('\x1b[?1049');
    expect(text).not.toContain('\x1b[?25l');
  });

  it('flushes tokens only per completed line, scrubbed, and flushes the tail on demand', () => {
    const { ctx, output } = fakeContext();
    const presenter = new ScrollbackPresenter(ctx);

    presenter.writeToken('Hello wor');
    expect(output()).toBe('');
    presenter.writeToken(
      'ld\nTOOL_CALL: {"id":"1","tool":"write_file","args":{"path":"x.txt"}}\nSecond line\ntail-without-newline',
    );
    expect(output()).toContain('Hello world');
    expect(output()).toContain('Second line');
    expect(output()).not.toContain('TOOL_CALL');
    expect(output()).not.toContain('tail-without-newline');

    presenter.flushTokens();
    expect(output()).toContain('tail-without-newline');
  });

  it('scrubToolMarkup removes tool-call markup but keeps prose (migrated V4 cases)', () => {
    expect(
      scrubToolMarkup(
        '<TOOL_CALL>{"id":"1","tool":"read_file","args":{"path":"package.json"}}</TOOL_CALL>Then I will verify the result.',
      ),
    ).toContain('Then I will verify the result.');
    expect(
      scrubToolMarkup(
        '<TOOL_CALL>{"id":"1","tool":"read_file","args":{"path":"package.json"}}</TOOL_CALL>Then I will verify the result.',
      ),
    ).not.toContain('TOOL_CALL');
    expect(scrubToolMarkup('TOOL_CALL: {"id":"1","tool":"read_file","args":{"path":"package.json"}}')).toBe('');
    expect(scrubToolMarkup('plain prose stays')).toBe('plain prose stays');
  });

  it('renders the receipt with artifacts, evidence, and real usage totals', () => {
    const { ctx, output } = fakeContext();
    const presenter = new ScrollbackPresenter(ctx);
    presenter.renderReceipt(
      {
        success: true,
        summary: 'All done',
        iterations: 3,
        elapsed: 5,
        errors: [],
        receipt: {
          success: true,
          reason: 'verified_workflow',
          summary: 'done',
          elapsed: 5,
          artifacts: [{ path: 'out.txt', bytes: 3, dryRun: false }],
          checks: [{ tool: 'write_file', label: 'file write', success: true, detail: 'wrote out.txt' }],
          errors: [],
          toolCount: 2,
        },
        usage: { promptTokens: 13, completionTokens: 5, totalTokens: 18, costUsd: 0.000076, estimated: false },
      } as any,
      'journal/path',
    );

    const text = output();
    expect(text).toContain('Completion Receipt');
    expect(text).toContain('out.txt');
    expect(text).toContain('Tokens');
    expect(text).toContain('13 in');
    expect(text).toContain('5 out');
    expect(text).toContain('$0.0001');
    expect(text).toContain('All done');
    expect(text).not.toContain('\x1b[?1049');
  });

  it('reports usage unavailable instead of a fabricated figure when totals are zero', () => {
    const { ctx, output } = fakeContext();
    const presenter = new ScrollbackPresenter(ctx);
    presenter.renderReceipt(
      {
        success: false,
        summary: 'stopped',
        iterations: 1,
        elapsed: 1,
        errors: [],
        usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0, costUsd: 0, estimated: true },
      } as any,
      'journal/path',
    );

    expect(output()).toContain('unavailable (provider did not report usage)');
  });
});

describe('AgentRuntime usage events (#102)', () => {
  it('emits MODEL_CALLED with cumulative usage from plan status', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-presenter-runtime-'));
    tempDirs.push(cwd);
    const runtime = new AgentRuntime({ cwd, command: 'execute', goal: 'demo' });
    runtime.start();
    runtime.handleStatus({
      iteration: 0,
      phase: 'plan',
      description: 'Iteration 1/40',
      done: false,
      usage: { promptTokens: 13, completionTokens: 5, totalTokens: 18, costUsd: 0.000076, estimated: false },
    } as any);

    const runs = ExecutionJournal.list(cwd);
    const events = ExecutionJournal.readEvents(cwd, runs[0].runId);
    const modelCalls = events.filter((e) => e.type === 'MODEL_CALLED');
    expect(modelCalls.length).toBeGreaterThan(0);
    const withUsage = modelCalls.find((e) => (e.data as any)?.usage);
    expect(withUsage).toBeDefined();
    expect((withUsage!.data as any).usage).toMatchObject({ promptTokens: 13, completionTokens: 5, totalTokens: 18 });
  });
});

describe('ScrollbackPresenter approvals + steering (#101/#103)', () => {
  it('renders an approval request with target, diff lines, and the y/N prompt', () => {
    const { ctx, output } = fakeContext();
    const presenter = new ScrollbackPresenter(ctx);
    presenter.renderApprovalRequest({
      id: 'a1',
      tool: 'write_file',
      permission: 'write',
      risk: 'medium',
      targetPath: 'src/app.ts',
      diffSummary: '- old line\n+ new line',
      description: 'Modify: app.ts',
      details: 'details',
    });

    const text = output();
    expect(text).toContain('Approval needed — write_file (medium)');
    expect(text).toContain('src/app.ts');
    expect(text).toContain('+ new line');
    expect(text).toContain('[y] approve');
  });

  it('renders queued and rejected steering lines', () => {
    const { ctx, output } = fakeContext();
    const presenter = new ScrollbackPresenter(ctx);
    presenter.renderSteeringQueued('focus on the tests');
    presenter.renderSteeringRejected('spam');

    const text = output();
    expect(text).toContain('Steering queued (takes effect at next step): focus on the tests');
    expect(text).toContain('Steering rejected (queue full or too long): spam');
  });
});

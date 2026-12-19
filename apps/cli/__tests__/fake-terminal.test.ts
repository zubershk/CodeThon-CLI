import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FakeTerminal, normalizeForSnapshot, tick } from './helpers/fake-terminal';
import { ScrollbackPresenter } from '../src/tui/scrollback-presenter';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import type { ApprovalPortRequest } from '../src/utils/approval-port';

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

const FIXED_TS = '2026-01-01T00:00:00.000Z';

describe('FakeTerminal harness (#108)', () => {
  it('presenter snapshot is deterministic after normalization (dates/ids)', () => {
    const terminal = new FakeTerminal({ env: {} });
    const presenter = new ScrollbackPresenter(terminal.displayContext());
    const startMs = Date.parse(FIXED_TS);
    presenter.renderStart({
      goal: 'build the thing',
      model: 'gpt-4o-mini',
      sessionId: '2026-01-01T00-00-00-000Z-deadbeef',
      journalPath: '.codethon/runs/run-abc123',
      askMode: false,
      dryRun: false,
    });
    presenter.renderEvent(
      {
        id: '1',
        runId: 'run-abc123',
        timestamp: FIXED_TS,
        type: 'PLAN_CREATED',
        message: 'Planning step 1',
      } as any,
      startMs,
    );

    const once = normalizeForSnapshot(terminal.output());
    const twice = normalizeForSnapshot(terminal.output());
    expect(once).toBe(twice);
    expect(once).toContain('build the thing');
    expect(once).toContain('<session>');
    expect(once).toContain('plan created');
    expect(once).not.toContain('deadbeef');
    expect(once).not.toContain('run-abc123');
  });

  it('printed sentinel survives a resize (no ESC c, output untouched)', async () => {
    const terminal = new FakeTerminal();
    const presenter = new ScrollbackPresenter(terminal.displayContext());
    presenter.writeToken('SENTINEL-LINE\n');
    presenter.flushTokens();
    const before = terminal.output();
    expect(before).toContain('SENTINEL-LINE');

    let resizes = 0;
    terminal.stdout.on('resize', () => {
      resizes++;
    });
    terminal.resize(120, 40);
    await tick();
    expect(resizes).toBe(1);
    expect(terminal.stdout.columns).toBe(120);
    // The harness resize itself writes nothing; a regression that
    // clears/redraws on resize (e.g. ESC c) would show up here and in
    // the repl-editor-history resize test.
    expect(terminal.output()).toBe(before);
    expect(terminal.output()).not.toContain('\x1bc');
  });

  it('readline keypress parsing is realistic: arrows edit, paste inserts without submitting', async () => {
    const terminal = new FakeTerminal();
    const { rl, keypresses, lines } = terminal.attachReadline();
    try {
      // Condition-based waits (not tick counts): readline processes
      // keypresses asynchronously, so fixed tick budgets race under load.
      terminal.writeInput('abc');
      await vi.waitFor(() => expect(keypresses.length).toBeGreaterThanOrEqual(3));
      terminal.writeInput('\x1b[D'); // left arrow
      await vi.waitFor(() => expect(keypresses.some((k) => k.name === 'left')).toBe(true));

      const beforeX = keypresses.length;
      terminal.writeInput('X');
      await vi.waitFor(() => expect(keypresses.length).toBeGreaterThan(beforeX));
      terminal.writeInput('\r');
      await vi.waitFor(() => expect(lines).toEqual(['abXc']));

      // Bracketed paste: content arrives as inserted text, no submit
      // until an explicit Enter afterwards.
      const beforePaste = keypresses.length;
      terminal.writeInput('\x1b[200~pasted text\x1b[201~');
      await vi.waitFor(() => expect(keypresses.length).toBeGreaterThan(beforePaste));
      expect(lines).toEqual(['abXc']);
      terminal.writeInput('\r');
      await vi.waitFor(() => expect(lines).toEqual(['abXc', 'pasted text']));
    } finally {
      rl.close();
    }
  });

  it('arrow editing works even when the parent shell exports TERM=dumb', async () => {
    // Node's readline disables cursor-editing keys under TERM=dumb (a real
    // TTY never is). CI never sets it, but agent shells do — the harness
    // simulates a TTY, so it must neutralize an inherited dumb TERM.
    const savedTerm = process.env.TERM;
    process.env.TERM = 'dumb';
    try {
      const terminal = new FakeTerminal();
      const { rl, lines } = terminal.attachReadline();
      try {
        // Sequential writes to the stream are processed in order; the final
        // waitFor covers the whole flow.
        terminal.writeInput('abc');
        terminal.writeInput('\x1b[D'); // left arrow
        terminal.writeInput('X');
        terminal.writeInput('\r');
        await vi.waitFor(() => expect(lines).toEqual(['abXc']));
      } finally {
        rl.close();
      }
      // The interface restore runs on close: the parent env is untouched.
      expect(process.env.TERM).toBe('dumb');
    } finally {
      if (savedTerm === undefined) delete process.env.TERM;
      else process.env.TERM = savedTerm;
    }
  });

  it('stream-level approval flow: prompt renders to fake stdout, stdin y answers it', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-fake-approval-'));
    tempDirs.push(cwd);
    const terminal = new FakeTerminal();
    const presenter = new ScrollbackPresenter(terminal.displayContext());
    const runtime = new AgentRuntime({ cwd, command: 'execute', goal: 'demo' });
    runtime.attachPresenter(presenter);
    runtime.attachInputArbiter();
    const { rl } = terminal.attachReadline();
    // Same wiring executeLineMode uses: rl lines feed the runtime arbiter.
    rl.on('line', (line: string) => {
      runtime.answerPendingApproval(line);
    });

    const req: ApprovalPortRequest = {
      id: 'a1',
      tool: 'write_file',
      permission: 'write',
      risk: 'medium',
      targetPath: 'src/app.ts',
      description: 'Modify: app.ts',
      details: 'd',
      diffSummary: '+ new line',
    };
    try {
      const pending = runtime.approvalPort.request(req);
      await tick(3);
      expect(terminal.output()).toContain('Approval needed — write_file (medium)');
      expect(terminal.output()).toContain('+ new line');
      expect(runtime.hasPendingApproval()).toBe(true);

      terminal.writeInput('y\n');
      await expect(pending).resolves.toBe(true);
      expect(runtime.hasPendingApproval()).toBe(false);
    } finally {
      rl.close();
      runtime.detachInputArbiter();
    }
  });

  it('steering queued renders to the fake stream', () => {
    const terminal = new FakeTerminal();
    const presenter = new ScrollbackPresenter(terminal.displayContext());
    presenter.renderSteeringQueued('focus on the tests');
    expect(terminal.output()).toContain('Steering queued (takes effect at next step): focus on the tests');
  });
});

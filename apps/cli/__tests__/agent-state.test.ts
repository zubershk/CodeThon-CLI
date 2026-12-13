import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { AgentStateMachine } from '../src/core/agent-state';
import { AgentRuntime } from '../src/runtime/agent-runtime';
import { ExecutionJournal } from '../src/journal/execution-journal';

describe('AgentStateMachine', () => {
  it('allows CHECKPOINTING -> BUILDING_CONTEXT (transient pause returns)', () => {
    const machine = new AgentStateMachine();
    machine.transition('ANALYZING', 'start');
    machine.transition('CHECKPOINTING', 'checkpoint');
    machine.transition('BUILDING_CONTEXT', 'context built');
    expect(machine.current()).toBe('BUILDING_CONTEXT');
  });

  it('throws on illegal transitions instead of silently succeeding', () => {
    const machine = new AgentStateMachine();
    expect(() => machine.transition('EXECUTING', 'skip ahead')).toThrow(
      /Invalid agent state transition: IDLE -> EXECUTING/,
    );
  });

  it('throws on transitions out of a terminal state', () => {
    const machine = new AgentStateMachine();
    machine.transition('ANALYZING', 'start');
    machine.transition('FAILED', 'boom');
    expect(() => machine.transition('EXECUTING', 'retry after failure')).toThrow(/terminal state FAILED/);
  });
});

describe('AgentRuntime startup path', () => {
  it('records no FAILED transition on start() + contextBuilt(), and checkpoints the pre-checkpoint state', () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-agent-state-'));
    try {
      const runtime = new AgentRuntime({ cwd, command: 'execute', goal: 'demo' });
      runtime.start();
      runtime.contextBuilt({ summary: 'ctx' } as any);

      expect((runtime as any).state.current()).toBe('BUILDING_CONTEXT');

      const runs = ExecutionJournal.list(cwd);
      expect(runs).toHaveLength(1);
      const events = ExecutionJournal.readEvents(cwd, runs[0].runId);
      const stateChanges = events.filter((event) => event.type === 'STATE_CHANGED');
      expect(stateChanges.some((event) => event.state === 'FAILED')).toBe(false);

      // #78 convergence: checkpoints are session-store events, and the
      // legacy per-run checkpoint.json is no longer written.
      const loaded = runtime.sessionStore.loadSession(runtime.sessionId)!;
      const checkpoint = loaded.records.find((r) => r.type === 'runtime-checkpoint');
      expect(checkpoint?.data.state).toBe('ANALYZING');
      expect(fs.existsSync(path.join(ExecutionJournal.runsRoot(cwd), runs[0].runId, 'checkpoint.json'))).toBe(false);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});

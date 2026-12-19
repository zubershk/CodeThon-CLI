/**
 * Agent supervisor (#219, orchestration epic #218): named agents with
 * dependency ordering, a concurrency cap, and dependency summaries
 * injected into dependents' prompts. Runs in-process; the server slice
 * (#221) exposes it over HTTP/SDK.
 *
 * Scheduling contract: an agent starts once every dependency is
 * settled (completed/failed/cancelled). A failed dependency does not
 * block dependents by default (make-k style) — its status and summary
 * are handed to the dependent so the prompt can react. Forward
 * references are allowed (a dependent may be registered first);
 * dependencies that are never registered keep it pending.
 */
export interface OrchestratedAgentSpec {
  name: string;
  prompt: string;
  dependsOn?: string[];
  /** Agent preset name for the child run. */
  agent?: string;
  maxIterations?: number;
}

export type OrchestratedAgentStatus = 'pending' | 'running' | 'completed' | 'failed' | 'cancelled';

/** One queued/delivered agent-to-agent message (#220). */
export interface AgentMessage {
  from: string;
  text: string;
  at: number;
  delivered: boolean;
}

export interface OrchestratedAgentState {
  name: string;
  prompt: string;
  dependsOn: string[];
  agent?: string;
  maxIterations?: number;
  status: OrchestratedAgentStatus;
  result?: Record<string, unknown>;
  error?: string;
  startedAt?: number;
  finishedAt?: number;
  messages: AgentMessage[];
  /** A cancel was requested while the agent was pending/running. */
  cancelRequested?: boolean;
}

/** Dependency summary handed to a launching dependent. */
export interface DependencyOutcome {
  name: string;
  status: OrchestratedAgentStatus;
  summary: string;
}

export type OrchestratorEvent =
  | { kind: 'registered'; name: string; dependsOn: string[] }
  | { kind: 'started'; name: string }
  | { kind: 'completed'; name: string; success: boolean; summary: string };

export interface AgentOrchestratorOptions {
  launch: (spec: OrchestratedAgentSpec, dependencies: DependencyOutcome[]) => Promise<Record<string, unknown>>;
  maxConcurrent?: number;
  onEvent?: (event: OrchestratorEvent) => void;
  /**
   * Deliver a message to a running agent (#220) — the loop enqueues it as
   * steering. Returns false when the agent cannot receive right now
   * (message stays queued and is flushed later).
   */
  deliver?: (name: string, text: string, from: string) => boolean;
  /** Cancel hook for running agents (the loop aborts the child run). */
  cancel?: (name: string) => void;
}

export type RegisterResult = { ok: true; name: string; status: OrchestratedAgentStatus } | { ok: false; error: string };

const DEFAULT_MAX_CONCURRENT = 2;

export class AgentOrchestrator {
  private readonly states = new Map<string, OrchestratedAgentState>();
  private readonly launchImpl: AgentOrchestratorOptions['launch'];
  private readonly maxConcurrent: number;
  private readonly onEvent?: (event: OrchestratorEvent) => void;
  private readonly deliverImpl?: AgentOrchestratorOptions['deliver'];
  private readonly cancelImpl?: AgentOrchestratorOptions['cancel'];
  private readonly blackboard = new Map<string, string>();
  private active = 0;

  constructor(options: AgentOrchestratorOptions) {
    this.launchImpl = options.launch;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.onEvent = options.onEvent;
    this.deliverImpl = options.deliver;
    this.cancelImpl = options.cancel;
  }

  /**
   * Cancel a pending or running agent: pending agents settle immediately
   * (dependents unblock), running agents get the loop cancel hook and
   * settle as cancelled unless they already succeeded.
   */
  cancel(name: string): { ok: true; status: OrchestratedAgentStatus } | { ok: false; error: string } {
    const state = this.states.get(name);
    if (!state) return { ok: false, error: `unknown agent "${name}"` };
    if (this.isSettled(state.status)) return { ok: false, error: `agent "${name}" already ${state.status}` };
    state.cancelRequested = true;
    if (state.status === 'pending') {
      state.status = 'cancelled';
      state.finishedAt = Date.now();
      this.pump();
    } else {
      this.cancelImpl?.(name);
    }
    return { ok: true, status: state.status };
  }

  /** Shared blackboard: set a note (#220). Empty key/value is rejected. */
  blackboardSet(key: string, value: string): { ok: true } | { ok: false; error: string } {
    const k = typeof key === 'string' ? key.trim() : '';
    if (!k) return { ok: false, error: 'blackboard key must be a non-empty string' };
    if (typeof value !== 'string' || value === '') {
      return { ok: false, error: 'blackboard value must be a non-empty string' };
    }
    this.blackboard.set(k, value);
    return { ok: true };
  }

  blackboardGet(key: string): string | undefined {
    return this.blackboard.get(key.trim());
  }

  blackboardAll(): Record<string, string> {
    return Object.fromEntries(this.blackboard);
  }

  /**
   * Send a message to a named agent (#220): delivered immediately when it
   * is running and reachable, otherwise queued for when it starts.
   */
  postMessage(
    name: string,
    text: string,
    from = 'parent',
  ): { ok: true; delivered: boolean } | { ok: false; error: string } {
    const state = this.states.get(name);
    if (!state) return { ok: false, error: `unknown agent "${name}"` };
    if (!this.isSettled(state.status) && state.status !== 'running' && state.status !== 'pending') {
      return { ok: false, error: `agent "${name}" cannot receive messages` };
    }
    if (state.status === 'completed' || state.status === 'failed' || state.status === 'cancelled') {
      return { ok: false, error: `agent "${name}" already finished` };
    }
    const message: AgentMessage = { from, text, at: Date.now(), delivered: false };
    state.messages.push(message);
    this.flushMessages(state);
    return { ok: true, delivered: message.delivered };
  }

  /** Try to deliver queued messages in order; stop at the first refusal. */
  private flushMessages(state: OrchestratedAgentState): void {
    if (!this.deliverImpl) return;
    for (const message of state.messages) {
      if (message.delivered) continue;
      if (!this.deliverImpl(state.name, message.text, message.from)) return;
      message.delivered = true;
    }
  }

  /** Register an agent; starts it when dependencies allow. */
  register(spec: OrchestratedAgentSpec): RegisterResult {
    const name = typeof spec.name === 'string' ? spec.name.trim() : '';
    if (!name) return { ok: false, error: 'agent name must be a non-empty string' };
    if (this.states.has(name)) return { ok: false, error: `agent "${name}" already exists` };
    const dependsOn = [...new Set((spec.dependsOn ?? []).map((d) => d.trim()).filter(Boolean))];
    if (dependsOn.includes(name)) return { ok: false, error: `agent "${name}" cannot depend on itself` };
    if (this.wouldCycle(name, dependsOn)) {
      return { ok: false, error: `dependency cycle detected for agent "${name}"` };
    }
    this.states.set(name, {
      name,
      prompt: spec.prompt,
      dependsOn,
      agent: spec.agent,
      maxIterations: spec.maxIterations,
      status: 'pending',
      messages: [],
    });
    this.onEvent?.({ kind: 'registered', name, dependsOn });
    this.pump();
    return { ok: true, name, status: this.states.get(name)!.status };
  }

  list(): OrchestratedAgentState[] {
    return [...this.states.values()].map((s) => this.copyState(s));
  }

  get(name: string): OrchestratedAgentState | undefined {
    const state = this.states.get(name);
    return state ? this.copyState(state) : undefined;
  }

  private copyState(state: OrchestratedAgentState): OrchestratedAgentState {
    return { ...state, dependsOn: [...state.dependsOn], messages: state.messages.map((m) => ({ ...m })) };
  }

  /** True if adding name→deps edges would close a loop in the known graph. */
  private wouldCycle(name: string, dependsOn: string[]): boolean {
    const reaches = (node: string, seen: Set<string>): boolean => {
      if (node === name) return true;
      if (seen.has(node)) return false;
      seen.add(node);
      const state = this.states.get(node);
      return state ? state.dependsOn.some((dep) => reaches(dep, seen)) : false;
    };
    return dependsOn.some((dep) => reaches(dep, new Set()));
  }

  private isSettled(status: OrchestratedAgentStatus): boolean {
    return status === 'completed' || status === 'failed' || status === 'cancelled';
  }

  private dependencyOutcomes(state: OrchestratedAgentState): DependencyOutcome[] | null {
    const outcomes: DependencyOutcome[] = [];
    for (const dep of state.dependsOn) {
      const depState = this.states.get(dep);
      // Unregistered dependency: keep waiting (forward reference may never resolve).
      if (!depState || !this.isSettled(depState.status)) return null;
      const result = depState.result ?? {};
      const summary =
        typeof result.summary === 'string' && result.summary ? result.summary : (depState.error ?? `(no summary)`);
      outcomes.push({ name: dep, status: depState.status, summary });
    }
    return outcomes;
  }

  /** Start as many eligible pending agents as the concurrency cap allows. */
  private pump(): void {
    for (const state of this.states.values()) {
      if (this.active >= this.maxConcurrent) return;
      if (state.status !== 'pending') continue;
      const dependencies = this.dependencyOutcomes(state);
      if (dependencies === null) continue;
      this.active += 1;
      state.status = 'running';
      state.startedAt = Date.now();
      this.onEvent?.({ kind: 'started', name: state.name });
      const spec: OrchestratedAgentSpec = {
        name: state.name,
        prompt: state.prompt,
        dependsOn: state.dependsOn,
        agent: state.agent,
        maxIterations: state.maxIterations,
      };
      // Launch synchronously (callers observe a running agent immediately);
      // a throwing launcher becomes a rejected promise like an async one.
      const launchPromise = (() => {
        try {
          return this.launchImpl(spec, dependencies);
        } catch (err) {
          return Promise.reject(err);
        }
      })();
      // Messages queued while pending deliver now that the agent runs.
      this.flushMessages(state);
      launchPromise
        .then(
          (result) => {
            state.result = result;
            if (result && result.success !== false) state.status = 'completed';
            else state.status = state.cancelRequested ? 'cancelled' : 'failed';
            const summary = typeof result?.summary === 'string' ? result.summary : '';
            this.onEvent?.({ kind: 'completed', name: state.name, success: state.status === 'completed', summary });
          },
          (err: unknown) => {
            // A launch aborted after cancel() settles as cancelled, not failed.
            state.status = state.cancelRequested ? 'cancelled' : 'failed';
            state.error = err instanceof Error ? err.message : String(err);
            this.onEvent?.({ kind: 'completed', name: state.name, success: false, summary: state.error });
          },
        )
        .finally(() => {
          state.finishedAt = Date.now();
          this.active -= 1;
          this.pump();
        });
    }
  }
}

/** Append settled dependency outcomes to a dependent agent's prompt. */
export function augmentPromptWithDependencies(prompt: string, dependencies: DependencyOutcome[]): string {
  if (dependencies.length === 0) return prompt;
  const lines = dependencies.map((d) => `- ${d.name} [${d.status}]: ${d.summary}`);
  return `${prompt}\n\n<DEPENDENCIES>\nDependency results:\n${lines.join('\n')}\n</DEPENDENCIES>`;
}

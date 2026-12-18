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
}

export type RegisterResult = { ok: true; name: string; status: OrchestratedAgentStatus } | { ok: false; error: string };

const DEFAULT_MAX_CONCURRENT = 2;

export class AgentOrchestrator {
  private readonly states = new Map<string, OrchestratedAgentState>();
  private readonly launchImpl: AgentOrchestratorOptions['launch'];
  private readonly maxConcurrent: number;
  private readonly onEvent?: (event: OrchestratorEvent) => void;
  private active = 0;

  constructor(options: AgentOrchestratorOptions) {
    this.launchImpl = options.launch;
    this.maxConcurrent = Math.max(1, options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
    this.onEvent = options.onEvent;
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
    });
    this.onEvent?.({ kind: 'registered', name, dependsOn });
    this.pump();
    return { ok: true, name, status: this.states.get(name)!.status };
  }

  list(): OrchestratedAgentState[] {
    return [...this.states.values()].map((s) => ({ ...s }));
  }

  get(name: string): OrchestratedAgentState | undefined {
    const state = this.states.get(name);
    return state ? { ...state } : undefined;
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
      launchPromise
        .then(
          (result) => {
            state.result = result;
            state.status = result && result.success === false ? 'failed' : 'completed';
            const summary = typeof result?.summary === 'string' ? result.summary : '';
            this.onEvent?.({ kind: 'completed', name: state.name, success: state.status === 'completed', summary });
          },
          (err: unknown) => {
            state.status = 'failed';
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

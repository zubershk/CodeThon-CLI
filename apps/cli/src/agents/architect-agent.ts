import { BaseAgent } from './base-agent';
import { ARCHITECT_AGENT_PROMPT } from '../prompts';
import { StateManager } from '../cil/state-manager';

export class ArchitectAgent extends BaseAgent {
  private state: StateManager;

  constructor() {
    super(ARCHITECT_AGENT_PROMPT);
    this.state = new StateManager();
  }

  protected override async onComplete(response: string): Promise<void> {
    const project = this.state.getProjectOrThrow();
    project.architecture = {
      stack: [],
      backendStructure: response,
      generatedAt: new Date().toISOString(),
    };
    this.state.saveArchitecture(project.architecture);
  }
}

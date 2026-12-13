import { BaseAgent } from './base-agent';
import { PM_AGENT_PROMPT } from '../prompts';
import { StateManager } from '../cil/state-manager';

export class PMAgent extends BaseAgent {
  private state: StateManager;

  constructor() {
    super(PM_AGENT_PROMPT);
    this.state = new StateManager();
  }

  protected override async onComplete(response: string): Promise<void> {
    const project = this.state.getProjectOrThrow();
    project.roadmap = {
      milestones: [],
      overview: this.extractSummary(response),
      generatedAt: new Date().toISOString(),
    };
    this.state.saveRoadmap(project.roadmap);
  }
}

import type { CommandResult } from '@codethon/shared-types';
import { LaunchAgent } from '../agents/launch-agent';
import { StateManager } from '../cil/state-manager';
import { logger } from '../utils';
import { writeFile } from '../utils/file-utils';
import { createMarkdownStreamRenderer } from '../utils/render';
import path from 'path';
import { showDiffAndApprove } from '../utils/approval';

export async function readmeCommand(askMode = false, dryRun = false): Promise<CommandResult> {
  logger.section('CodeThon CLI — README Generation');

  const state = new StateManager();
  const project = state.getProject();
  if (!project) {
    logger.error('No active project. Run `/init` inside ct, or `ct init` from your shell.');
    return { success: false, message: 'No active project' };
  }

  const agent = new LaunchAgent();
  const stream = createMarkdownStreamRenderer({ title: 'README Draft' });

  try {
    const details = await agent.runStream(
      'readme',
      (token) => stream.write(token),
      `Project: ${project.idea}\nStack: ${project.stack}`,
    );
    stream.end();

    const readmePath = path.join(process.cwd(), 'README.md');
    if (dryRun) {
      logger.info(`[DRY RUN] Would write README to ${readmePath} (${details.length} chars)`);
      return { success: true, message: '[DRY RUN] Would generate README', data: { readme: details, dryRun: true } };
    }
    if (askMode) {
      const approved = await showDiffAndApprove(readmePath, details);
      if (!approved) {
        logger.info('README write rejected');
        return { success: false, message: 'README write rejected by user' };
      }
    }
    writeFile(readmePath, details);
    logger.info('');
    logger.labelValue('Saved to', readmePath);

    project.outputs.push('README generated');
    state.updateProject({ outputs: project.outputs });

    return { success: true, message: 'README generated', data: { readme: details } };
  } catch (error) {
    stream.end();
    logger.error(`Error: ${error instanceof Error ? error.message : 'Unknown error'}`);
    return { success: false, message: 'Failed to generate README' };
  }
}

import chalk from 'chalk';
import type { CommandResult } from '@codethon/shared-types';
import { BuildEngine } from '../cil/build-engine';
import { StateManager } from '../cil/state-manager';
import { logger } from '../utils';
import { startAgent, succeedAgent, failAgent } from '../utils/agent-feed';
import { PrintModeApprovalPort } from '../utils/approval-port';

/** Real-stdout writer captured at load, before redirect wrappers patch process.stdout (#106). */
const REAL_STDOUT_WRITE = process.stdout.write.bind(process.stdout);

export interface BuildCommandOptions {
  printMode?: boolean;
  writeStdout?: (text: string) => void;
}

export async function buildCommand(
  goal?: string,
  askMode = false,
  dryRun = false,
  options?: BuildCommandOptions,
): Promise<CommandResult> {
  const printMode = options?.printMode === true;
  const writeStdout =
    options?.writeStdout ??
    ((text: string) => {
      REAL_STDOUT_WRITE(text);
    });
  logger.section('CodeThon CLI — Autonomous Builder');

  const state = new StateManager();
  const project = state.getProject();

  if (!project) {
    logger.error('No active project. Run `/init` inside ct, or `ct init` from your shell.');
    return { success: false, message: 'No active project' };
  }

  const buildGoal = goal || project.idea || 'Build a complete working application';
  // --print (#106): approvals fail closed regardless of TTY.
  const engine = new BuildEngine(process.cwd(), askMode, dryRun, printMode ? new PrintModeApprovalPort() : undefined);

  try {
    // Step 1: Analyze
    startAgent('Architect', `Analyzing project structure...`);
    const analysis = await engine.analyzeProject();
    succeedAgent(`${analysis.techStack.join(', ') || 'Mixed'} project, ${analysis.structure.length} files`);

    console.log('');

    // Step 2: Generate & execute build plan with streaming
    startAgent('Build', `Generating build plan for: ${buildGoal}`);
    const result = await engine.build(buildGoal, () => {});
    succeedAgent(`${result.filesWritten} files written, ${result.commandsRun} commands executed`);

    // Step 3: Auto-fix
    if (result.errors.length > 0) {
      startAgent('Debug', `Auto-fixing ${result.errors.length} issues...`);
      const fixResult = await engine.autoFix(() => {});
      succeedAgent(`Fixed ${fixResult.filesFixed} files`);
    } else {
      succeedAgent('No issues to fix');
    }

    console.log('');

    // Summary
    logger.resultSummary('Build Complete', [
      `${chalk.hex('#82f7a6')('Files created/modified')}: ${result.filesWritten}`,
      `${chalk.hex('#74d7ff')('Commands executed')}: ${result.commandsRun}`,
      `${result.errors.length > 0 ? chalk.hex('#ff5c7a')('Errors') : chalk.hex('#82f7a6')('Errors')}: ${result.errors.length}`,
    ]);

    if (printMode) {
      // --print (#106): everything above went to stderr via the CLI
      // redirect wrapper; stdout carries only this final summary.
      writeStdout(
        `Build ${result.errors.length === 0 ? 'complete' : 'completed with errors'} · ${result.filesWritten} file${result.filesWritten === 1 ? '' : 's'} written · ${result.commandsRun} command${result.commandsRun === 1 ? '' : 's'} executed · ${result.errors.length} error${result.errors.length === 1 ? '' : 's'}\n`,
      );
    }

    state.updateProject({ outputs: [...(project.outputs || []), `Autonomous build: ${buildGoal}`] });

    return {
      success: result.errors.length === 0,
      message: result.errors.length === 0 ? 'Build complete' : 'Build completed with errors',
      data: { goal: buildGoal, result },
    };
  } catch (error) {
    failAgent(error instanceof Error ? error.message : 'Build failed');
    logger.error(`Build failed: ${error instanceof Error ? error.message : 'Unknown error'}`);
    return { success: false, message: 'Build failed' };
  }
}

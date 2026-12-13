import chalk from 'chalk';
import type { CommandResult } from '@codethon/shared-types';
import { DebugAgent } from '../agents/debug-agent';
import { StateManager } from '../cil/state-manager';
import { HealthScoreCalculator } from '../cil/health-score';
import { logger } from '../utils';
import { parseBuildErrors, formatParsedErrors, generateFixSuggestions } from '../utils/error-parser';
import { requireApproval } from '../utils/approval';
import { TerminalPreview, renderTerminalBox, renderTerminalLine, renderTerminalClose } from '../utils/terminal-preview';
import { createMarkdownStreamRenderer } from '../utils/render';
import { promptConfirm, promptInput } from '../utils/prompt';

export async function debugCommand(errorInput?: string, askMode = false, dryRun = false): Promise<CommandResult> {
  logger.section('CodeThon CLI — Debug Assistant');

  const state = new StateManager();

  // If no direct error input, try to collect build output automatically
  let errorText = errorInput || '';
  if (!errorText && dryRun) {
    logger.info(`${chalk.hex('#ffcf5c')('\u26A0')} [DRY RUN] Would run: npm run build (to auto-collect errors)`);
  } else if (!errorText && askMode) {
    const approved = await requireApproval({
      type: 'command',
      description: 'npm run build',
      details: 'Auto-collect build errors for debugging',
      risk: 'medium',
    });
    if (approved) {
      const preview = new TerminalPreview();
      renderTerminalBox('Auto-collecting build errors...');
      const buildResult = await preview.run(
        'npm run build 2>&1',
        process.cwd(),
        (line) => {
          renderTerminalLine(line, 'stdout');
        },
        60000,
      );
      renderTerminalClose(buildResult);
      errorText = buildResult.stdout + '\n' + buildResult.stderr;
    } else {
      logger.warn('Skipped auto-collect (rejected)');
    }
  } else if (!errorText) {
    // Auto-collect build errors
    const preview = new TerminalPreview();
    renderTerminalBox('Auto-collecting build errors...');
    const buildResult = await preview.run(
      'npm run build 2>&1',
      process.cwd(),
      (line) => {
        renderTerminalLine(line, 'stdout');
      },
      60000,
    );
    renderTerminalClose(buildResult);
    errorText = buildResult.stdout + '\n' + buildResult.stderr;
  }

  // Parse errors
  const parsedErrors = parseBuildErrors(errorText);
  const suggestions = generateFixSuggestions(parsedErrors);

  if (parsedErrors.length > 0) {
    logger.subsection('Parsed Errors');
    console.log(formatParsedErrors(parsedErrors));
    console.log('');

    if (suggestions.length > 0) {
      logger.subsection('Suggested Fixes');
      for (const s of suggestions) {
        const isCmd = s.startsWith('ct ') || s.startsWith('npm ') || s.startsWith('npx ');
        if (isCmd) {
          logger.commandBlock(s);
        } else {
          logger.bullet(s);
        }
      }
      console.log('');
    }
  }

  // Ask user for additional error context
  const extraContext = await promptInput({
    message: 'Additional error context or the specific error message',
    defaultValue: parsedErrors.length > 0 ? parsedErrors[0].message : errorText.slice(0, 200),
  });

  const agent = new DebugAgent();
  agent.setProjectRoot(process.cwd());
  const stream = createMarkdownStreamRenderer({ title: 'Debug Analysis' });

  try {
    const analysisContext = [
      `Error: ${extraContext}`,
      parsedErrors.length > 0
        ? `Parsed ${parsedErrors.length} errors:\n${parsedErrors.map((e) => `- ${e.file}:${e.line}:${e.col} ${e.message}`).join('\n')}`
        : '',
      `Auto-suggestions: ${suggestions.join('; ')}`,
      `Full build output:\n\`\`\`\n${errorText.slice(0, 3000)}\n\`\`\``,
    ]
      .filter(Boolean)
      .join('\n\n');

    const analysis = await agent.runStream(analysisContext, (token) => stream.write(token));
    stream.end();
    console.log('');

    // Offer to auto-fix via tool calling
    if (parsedErrors.length > 0) {
      const wantFix = await promptConfirm({
        message: 'Attempt to auto-fix these errors?',
        defaultValue: true,
      });

      if (wantFix && dryRun) {
        logger.info(`${chalk.hex('#ffcf5c')('\u26A0')} [DRY RUN] Would run auto-fix (BuildEngine.autoFix)`);
      } else if (wantFix) {
        logger.info('');
        logger.info(`${chalk.hex('#74d7ff')('\u25B8')} Running auto-fix...\n`);

        const engine = new (await import('../cil/build-engine')).BuildEngine(process.cwd(), askMode, dryRun);
        const fixResult = await engine.autoFix((token) => {
          process.stdout.write(token);
        });

        console.log('');
        if (fixResult.filesFixed > 0) {
          logger.resultSummary('Auto-Fix Applied', [`${chalk.hex('#82f7a6')('Files fixed')}: ${fixResult.filesFixed}`]);
        }
      }
    }

    state.updateProject({ sprintPhase: 'debugging' });

    const health = new HealthScoreCalculator();
    const score = health.calculate();
    logger.bullet(`Health Score: ${score.overall}/100`);

    return {
      success: true,
      message: 'Debug analysis complete',
      data: { analysis, parsedErrors, suggestions },
    };
  } catch (error) {
    stream.end();
    logger.error(error instanceof Error ? error.message : String(error));
    return { success: false, message: 'Failed to analyze error' };
  }
}

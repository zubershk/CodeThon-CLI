import fs from 'fs';
import chalk from 'chalk';
import type { CommandResult } from '@codethon/shared-types';
import { TestAgent } from '../features/test-agent';
import { logger } from '../utils';
import { requireApproval, showDiffAndApprove } from '../utils/approval';

interface GuardOptions {
  askMode?: boolean;
  dryRun?: boolean;
}

async function runTestGen(args: string[], options: GuardOptions): Promise<CommandResult> {
  const testAgent = new TestAgent(process.cwd());
  let sub = args[0]?.toLowerCase();

  if (!sub || sub === 'help') {
    logger.section('Test Agent');
    const cmds = [
      ['status', 'Show detected test framework'],
      ['generate', '<file>  Generate tests for a source file'],
      ['generate-all', '[dir]   Generate tests for all source files'],
      ['coverage', 'Analyze test coverage'],
      ['mutate', 'Run mutation tests to measure test quality'],
    ];
    for (let i = 0; i < cmds.length; i++) {
      logger.info(
        `  ${chalk.hex('#74d7ff')(`[${i + 1}]`)} ${chalk.hex('#f7fff9')(cmds[i][0].padEnd(14))} ${chalk.hex('#899691')(cmds[i][1])}`,
      );
    }
    console.log('');
    logger.info(chalk.hex('#899691')('  Type /test <number> or /test <name>, e.g. /test 1 or /test status'));
    return { success: true, message: 'Test commands listed' };
  }

  // Number alias: /test 1 -> status
  const numIndex = parseInt(sub, 10);
  const numMap = ['status', 'generate', 'generate-all', 'coverage', 'mutate'];
  if (!isNaN(numIndex) && numIndex >= 1 && numIndex <= numMap.length) {
    sub = numMap[numIndex - 1];
  }

  if (sub === 'status') {
    const framework = testAgent.detectFramework();
    logger.section('Test Status');
    logger.labelValue('Framework', framework, chalk.hex('#74d7ff'));
    if (framework === 'unknown') {
      logger.info(chalk.hex('#ffcf5c')('  No test framework detected. Install vitest or jest to get started.'));
    }
    return { success: true, message: `Framework: ${framework}` };
  }

  if (sub === 'generate') {
    const file = args[1];
    if (!file) {
      logger.warn('Usage: /test generate <source-file>');
      return { success: false, message: 'Missing file argument' };
    }
    if (!fs.existsSync(file)) {
      logger.warn(`File not found: ${file}`);
      return { success: false, message: 'File not found' };
    }
    logger.highlight(`Generating tests for ${file}...`);
    const result = await testAgent.generateTests(file);
    if (!result) {
      logger.error('Failed to generate tests');
      return { success: false, message: 'Generation failed' };
    }
    if (options.dryRun) {
      logger.info(`[DRY RUN] Would write tests to ${result.file}`);
      return {
        success: true,
        message: `[DRY RUN] Would generate ${result.file}`,
        data: { dryRun: true, file: result.file },
      };
    }
    if (options.askMode) {
      const approved = await showDiffAndApprove(
        (testAgent as any).fullPath ? (testAgent as any).fullPath(result.file) : result.file,
        result.content,
      );
      if (!approved) {
        logger.info('Test write rejected');
        return { success: false, message: 'Test write rejected by user' };
      }
    }
    testAgent.writeTests([result]);
    logger.success(`Tests written to ${chalk.hex('#74d7ff')(result.file)}`);
    return { success: true, message: `Generated ${result.file}` };
  }

  if (sub === 'generate-all') {
    const dir = args[1] || 'src';
    logger.highlight(`Generating tests for all files in ${dir}...`);
    const results = await testAgent.generateAllTests(dir);
    if (results.length === 0) {
      logger.info('No new tests needed');
      return { success: true, message: 'No tests generated' };
    }
    if (options.dryRun) {
      logger.info(`[DRY RUN] Would write ${results.length} test file(s):`);
      for (const r of results) logger.info(`  ${r.file}`);
      return {
        success: true,
        message: `[DRY RUN] Would generate ${results.length} test(s)`,
        data: { dryRun: true, files: results.map((r) => r.file) },
      };
    }
    if (options.askMode) {
      const approved = await requireApproval({
        type: 'write_file',
        description: `Write ${results.length} generated test file(s)`,
        details: results.map((r) => r.file).join('\n'),
        risk: 'medium',
      });
      if (!approved) {
        logger.info('Test write rejected');
        return { success: false, message: 'Test write rejected by user' };
      }
    }
    const count = testAgent.writeTests(results);
    logger.success(`Generated ${count} test file(s)`);
    for (const r of results) logger.info(`  ${chalk.hex('#899691')(r.file)}`);
    return { success: true, message: `${count} test(s) generated` };
  }

  if (sub === 'coverage') {
    logger.highlight('Analyzing coverage...');
    const report = await testAgent.analyzeCoverage();
    if (report.totalLines === 0) {
      logger.warn('Coverage not available. Try: vitest run --coverage');
      return { success: false, message: 'No coverage data' };
    }
    logger.section('Coverage Report');
    logger.labelValue(
      'Coverage',
      `${report.percentage}%`,
      report.percentage > 80 ? chalk.hex('#82f7a6') : chalk.hex('#ffcf5c'),
    );
    logger.labelValue('Covered', `${report.coveredLines}/${report.totalLines} lines`, chalk.hex('#74d7ff'));
    return { success: true, message: `Coverage: ${report.percentage}%` };
  }

  if (sub === 'mutate') {
    if (options.dryRun) {
      logger.info('[DRY RUN] Would run mutation tests (mutates sources, then restores)');
      return { success: true, message: '[DRY RUN] Would run mutation tests' };
    }
    if (options.askMode) {
      const approved = await requireApproval({
        type: 'command',
        description: 'Run mutation tests',
        details: 'Temporarily mutates source files and restores them',
        risk: 'medium',
      });
      if (!approved) {
        logger.info('Mutation tests cancelled (rejected)');
        return { success: false, message: 'Mutation tests cancelled by user' };
      }
    }
    logger.highlight('Running mutation tests...');
    const result = await testAgent.runMutationTests();
    if (result.total === 0) {
      logger.warn('Mutation testing requires vitest or jest');
      return { success: false, message: 'Unsupported framework' };
    }
    logger.section('Mutation Test Results');
    logger.labelValue('Passed', String(result.passed), chalk.hex('#82f7a6'));
    logger.labelValue('Killed', String(result.killed), chalk.hex('#ff5c7a'));
    logger.labelValue('Total', String(result.total), chalk.hex('#74d7ff'));
    const score = result.total > 0 ? Math.round((result.killed / result.total) * 100) : 0;
    logger.labelValue('Score', `${score}%`, score > 70 ? chalk.hex('#82f7a6') : chalk.hex('#ffcf5c'));
    return { success: true, message: `Mutation score: ${score}%` };
  }

  logger.warn('Unknown subcommand. Try /test for available commands');
  return { success: false, message: 'Unknown subcommand' };
}

export async function testGenCommand(...args: string[]): Promise<CommandResult> {
  return runTestGen(args, {});
}

export async function testGenCommandWithFlags(args: string[], options: GuardOptions): Promise<CommandResult> {
  return runTestGen(args, options);
}

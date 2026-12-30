import chalk from 'chalk';
import type { CommandResult } from '@codethon/shared-types';
import { GitIntegration } from '../features/git-integration';
import { logger } from '../utils';
import { requireApproval } from '../utils/approval';

interface GuardOptions {
  askMode?: boolean;
  dryRun?: boolean;
}

async function runGit(args: string[], options: GuardOptions): Promise<CommandResult> {
  const git = new GitIntegration(process.cwd());
  let sub = args[0]?.toLowerCase();

  if (!sub || sub === 'help') {
    logger.section('Git Integration');
    const cmds = [
      ['status', 'Show changed files and recent commits'],
      ['diff', 'Show full diff of changes'],
      ['suggest', 'AI-powered commit message suggestion'],
      ['review', 'AI code review of current changes'],
      ['pr', 'Create a PR with AI-generated title/desc'],
      ['branch', 'Suggest a branch name for changes'],
      ['blame', 'Show who changed each line of a file'],
      ['stash', 'List, save, apply, pop, or drop stashed changes'],
    ];
    for (let i = 0; i < cmds.length; i++) {
      logger.info(
        `  ${chalk.hex('#74d7ff')(`[${i + 1}]`)} ${chalk.hex('#f7fff9')(cmds[i][0].padEnd(9))} ${chalk.hex('#899691')(cmds[i][1])}`,
      );
    }
    console.log('');
    logger.info(chalk.hex('#899691')('  Type /git <number> or /git <name>, e.g. /git 1 or /git status'));
    return { success: true, message: 'Git commands listed' };
  }

  // Number alias: /git 1 -> status
  const numIndex = parseInt(sub, 10);
  const numMap = ['status', 'diff', 'suggest', 'review', 'pr', 'branch', 'blame', 'stash'];
  if (!isNaN(numIndex) && numIndex >= 1 && numIndex <= numMap.length) {
    sub = numMap[numIndex - 1];
  }

  if (sub === 'status') {
    const files = git.getChangedFiles();
    const commits = git.getRecentCommits(5);
    logger.section('Git Status');
    if (files.length > 0) {
      logger.info(`${chalk.hex('#ffcf5c')(`${files.length}`)} changed file(s):`);
      for (const f of files) logger.info(`  ${chalk.hex('#899691')(f)}`);
    } else {
      logger.info(chalk.hex('#899691')('No changes'));
    }
    logger.info('');
    logger.info(chalk.hex('#899691')('Recent commits:'));
    for (const c of commits.split('\n').filter(Boolean)) {
      logger.info(`  ${chalk.hex('#899691')(c)}`);
    }
    return { success: true, message: 'Git status displayed' };
  }

  if (sub === 'diff') {
    const diff = git.getDiff();
    if (!diff) {
      logger.warn('No changes to show');
      return { success: true, message: 'No diff' };
    }
    console.log(diff.slice(0, 5000));
    if (diff.length > 5000) logger.info(chalk.hex('#899691')(`... (${diff.length - 5000} more chars)`));
    return { success: true, message: 'Diff displayed' };
  }

  if (sub === 'suggest' || sub === 'commit') {
    logger.highlight('Analyzing changes...');
    const suggestion = await git.generateCommitMessage();
    console.log('');
    logger.info(`${chalk.hex('#f7fff9').bold('Suggested commit:')}`);
    logger.info(
      `  ${chalk.hex('#74d7ff')(suggestion.type)}${suggestion.scope ? chalk.hex('#899691')(`(${suggestion.scope})`) : ''}: ${suggestion.description}`,
    );
    logger.info(`  ${chalk.hex('#899691')(suggestion.message)}`);
    return { success: true, message: suggestion.message, data: suggestion as any };
  }

  if (sub === 'review') {
    logger.highlight('Reviewing code...');
    const comments = await git.reviewCode();
    if (comments.length === 0) {
      logger.info(chalk.hex('#82f7a6')('No issues found.'));
      return { success: true, message: 'No issues' };
    }
    logger.section('Code Review');
    for (const c of comments) {
      const icon =
        c.severity === 'error'
          ? chalk.hex('#ff5c7a')('\u2717')
          : c.severity === 'warning'
            ? chalk.hex('#ffcf5c')('\u26A0')
            : chalk.hex('#7aa7ff')('\u2139');
      logger.info(`  ${icon} ${chalk.hex('#899691')(c.file)}:${c.line} ${c.message}`);
      if (c.suggestion) logger.info(`    ${chalk.hex('#899691')('Fix:')} ${c.suggestion}`);
    }
    return { success: true, message: `${comments.length} review comment(s)` };
  }

  if (sub === 'pr') {
    if (options.dryRun) {
      logger.info(
        '[DRY RUN] Would create branch feature/auto-<timestamp>, add + commit changed files, push, and open a PR with gh',
      );
      return { success: true, message: '[DRY RUN] Would create PR' };
    }
    if (options.askMode) {
      const changed = git.getChangedFiles();
      const approved = await requireApproval({
        type: 'command',
        description: 'Create PR (checkout branch, add, commit, push, gh pr create)',
        details: `Changed files (${changed.length}):\n${changed.slice(0, 20).join('\n')}`,
        risk: 'high',
      });
      if (!approved) {
        logger.info('PR creation cancelled (rejected)');
        return { success: false, message: 'PR creation cancelled by user' };
      }
    }
    logger.highlight('Creating PR...');
    const pr = await git.createPR(args.slice(1).join(' ') || undefined);
    logger.success(`PR created: ${pr.url}`);
    return { success: true, message: `PR: ${pr.url}`, data: pr };
  }

  if (sub === 'branch') {
    const name = await git.suggestBranchName();
    logger.info(`Suggested branch: ${chalk.hex('#74d7ff')(name)}`);
    return { success: true, message: name };
  }

  if (sub === 'blame') {
    const filePath = args[1];
    if (!filePath) {
      logger.warn('Usage: /git blame <file>');
      return { success: false, message: 'Missing file path' };
    }
    logger.highlight(`Blaming ${filePath}...`);
    const blameLines = await git.getBlame(filePath);
    if (blameLines.length === 0) {
      logger.warn('No blame data available');
      return { success: true, message: 'No blame data' };
    }
    logger.section(`Git Blame: ${filePath}`);
    for (const bl of blameLines) {
      const author = chalk.hex('#74d7ff')(bl.author.padEnd(12));
      const time = chalk.hex('#899691')(bl.time.padEnd(12));
      const summary = chalk.hex('#f7fff9')(bl.summary);
      const content = chalk.hex('#666666')(bl.content);
      logger.info(`  ${bl.line.toString().padStart(4)}  ${author}  ${time}  ${summary}  ${content}`);
    }
    return { success: true, message: `Blame shown for ${blameLines.length} line(s)` };
  }

  if (sub === 'stash') {
    const stashSub = args[1]?.toLowerCase();
    if (!stashSub || stashSub === 'list') {
      const entries = git.listStashes();
      if (entries.length === 0) {
        logger.info('No stashed changes');
        return { success: true, message: 'No stashes' };
      }
      logger.section('Git Stash');
      for (const e of entries) {
        logger.info(`  ${chalk.hex('#74d7ff')(`stash@{${e.index}}`)}  ${chalk.hex('#f7fff9')(e.message)}`);
      }
      return { success: true, message: `${entries.length} stash entry(ies)` };
    }

    if (stashSub === 'save') {
      const message = args.slice(2).join(' ') || undefined;
      const result = git.stashSave(message);
      if (!result.success) {
        logger.error(result.message);
        return { success: false, message: result.message };
      }
      logger.success(result.message);
      return { success: true, message: result.message };
    }

    if (stashSub === 'pop') {
      const index = args[2] ? parseInt(args[2]) : undefined;
      const result = git.stashPop(index);
      if (!result.success) {
        logger.error(result.message);
        return { success: false, message: result.message };
      }
      logger.success(result.message);
      return { success: true, message: result.message };
    }

    if (stashSub === 'apply') {
      const index = args[2] ? parseInt(args[2]) : undefined;
      const result = git.stashApply(index);
      if (!result.success) {
        logger.error(result.message);
        return { success: false, message: result.message };
      }
      logger.success(result.message);
      return { success: true, message: result.message };
    }

    if (stashSub === 'drop') {
      const index = args[2] ? parseInt(args[2]) : undefined;
      if (index === undefined) {
        logger.warn('Usage: /git stash drop <index>');
        return { success: false, message: 'Missing stash index' };
      }
      const result = git.stashDrop(index);
      if (!result.success) {
        logger.error(result.message);
        return { success: false, message: result.message };
      }
      logger.success(result.message);
      return { success: true, message: result.message };
    }

    logger.warn(`Unknown stash subcommand. Use /git stash list`);
    return { success: false, message: 'Unknown stash subcommand' };
  }

  logger.warn(`Unknown subcommand. Try /git for available commands`);
  return { success: false, message: 'Unknown subcommand' };
}

export async function gitCommand(...args: string[]): Promise<CommandResult> {
  return runGit(args, {});
}

export async function gitCommandWithFlags(args: string[], options: GuardOptions): Promise<CommandResult> {
  return runGit(args, options);
}

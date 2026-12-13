import chalk from 'chalk';
import readline from 'readline';
import fs from 'fs';
import path from 'path';
import { stripAnsi } from '../ui/terminal-text';
import type { StructuredDiff } from './approval-port';

export const MAX_DIFF_CHARS = 8000;

function capDiffText(text: string | undefined): { text?: string; truncated: boolean } {
  if (text === undefined) return { truncated: false };
  if (text.length <= MAX_DIFF_CHARS) return { text, truncated: false };
  return { text: text.slice(0, MAX_DIFF_CHARS), truncated: true };
}

export interface ApprovalRequest {
  type: 'command' | 'write_file' | 'modify_file';
  description: string;
  details: string;
  risk: 'low' | 'medium' | 'high';
}

export async function requireApproval(request: ApprovalRequest): Promise<boolean> {
  // Fail closed: without an interactive terminal there is nobody to ask, so
  // approval is denied — never hang waiting for piped stdin, and never
  // consume piped input as an approval.
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('  [codethon] approval unavailable in non-interactive mode; denying by default');
    return false;
  }

  const border = chalk.hex('#ffcf5c').bold('\u2500'.repeat(54));

  console.log(`\n  ${border}`);
  console.log(`  ${chalk.hex('#ffcf5c').bold('\u26A0')}  ${chalk.hex('#f7fff9').bold('APPROVAL REQUIRED')}`);
  console.log(`  ${border}`);

  const riskColor =
    request.risk === 'high'
      ? chalk.bgHex('#ff5c7a').hex('#fff7fa').bold
      : request.risk === 'medium'
        ? chalk.bgHex('#ffcf5c').hex('#100b00').bold
        : chalk.bgHex('#82f7a6').hex('#00110b').bold;

  console.log(
    `  ${chalk.hex('#899691')('\u2502')}  ${chalk.hex('#f7fff9').bold('Action:')} ${chalk.hex('#f7fff9')(request.description)}`,
  );
  console.log(
    `  ${chalk.hex('#899691')('\u2502')}  ${chalk.hex('#f7fff9').bold('Risk:')}   ${riskColor(` ${request.risk.toUpperCase()} `)}`,
  );
  console.log(`  ${chalk.hex('#899691')('\u2502')}`);
  console.log(
    `  ${chalk.hex('#899691')('\u2502')}  ${request.details.replace(/\n/g, '\n  ' + chalk.hex('#899691')('\u2502') + '  ')}`,
  );
  console.log(`  ${border}`);

  return askYesNo('  Proceed?');
}

export async function askYesNo(prompt: string): Promise<boolean> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error('  [codethon] confirmation unavailable in non-interactive mode; answering no');
    return false;
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  return new Promise((resolve) => {
    let settled = false;
    const settle = (value: boolean) => {
      if (settled) return;
      settled = true;
      try {
        rl.close();
      } catch {
        /* ignore */
      }
      resolve(value);
    };
    rl.on('close', () => settle(false));
    rl.question(`${prompt} ${chalk.hex('#899691')('(y/N)')} `, (answer) => {
      settle(answer.toLowerCase() === 'y' || answer.toLowerCase() === 'yes');
    });
  });
}

export interface FileDiffApproval {
  type: 'write_file' | 'modify_file';
  description: string;
  details: string;
  risk: 'low' | 'medium' | 'high';
  /** Plain-text (ANSI-free, capped) diff for journal/presenter rendering. */
  diffSummary: string;
  changedLines: number;
  /** Structured diff payload (#161); old/new contents capped at MAX_DIFF_CHARS. */
  diff: StructuredDiff;
}

/**
 * Build the structured diff-approval payload for a proposed file write
 * (shared by showDiffAndApprove and the ApprovalPort path, #101). The
 * chalked `details` preserves the legacy panel rendering exactly;
 * `diffSummary` is the same diff without ANSI codes.
 */
export function buildFileDiffApproval(filePath: string, newContent: string): FileDiffApproval {
  if (!fs.existsSync(filePath)) {
    const size = `~${(newContent.length / 1024).toFixed(1)}KB`;
    const cappedNew = capDiffText(newContent);
    return {
      type: 'write_file',
      description: `Create new file: ${path.basename(filePath)}`,
      details: `Path: ${filePath}\nSize: ${size}`,
      risk: 'low',
      diffSummary: `New file: ${path.basename(filePath)} (${size})`,
      changedLines: newContent.split('\n').length,
      diff: {
        path: filePath,
        ...(cappedNew.text !== undefined ? { newText: cappedNew.text } : {}),
        ...(cappedNew.truncated ? { truncated: true } : {}),
      },
    };
  }

  const oldContent = fs.readFileSync(filePath, 'utf-8');
  const oldLines = oldContent.split('\n');
  const newLines = newContent.split('\n');

  const diffLines: string[] = [];
  const maxDiff = 30;
  let changes = 0;

  for (let i = 0; i < Math.max(oldLines.length, newLines.length); i++) {
    if (oldLines[i] !== newLines[i]) {
      if (diffLines.length < maxDiff) {
        if (oldLines[i] !== undefined) {
          diffLines.push(`  ${chalk.hex('#ff5c7a')('- ' + oldLines[i])}`);
        }
        if (newLines[i] !== undefined) {
          diffLines.push(`  ${chalk.hex('#82f7a6')('+ ' + newLines[i])}`);
        }
      }
      changes++;
    }
  }

  const summary = `File: ${filePath}\nChanges: ${changes} line${changes !== 1 ? 's' : ''}`;
  const diff =
    diffLines.length > 0
      ? `Changes:\n${diffLines.join('\n')}${changes > maxDiff ? `\n... and ${changes - maxDiff} more changes` : ''}`
      : 'Content changed (structure differs)';
  const plainDiff =
    diffLines.map((l) => stripAnsi(l)).join('\n') +
    (changes > maxDiff && diffLines.length > 0 ? `\n... and ${changes - maxDiff} more changes` : '');

  const cappedOld = capDiffText(oldContent);
  const cappedNew = capDiffText(newContent);
  return {
    type: 'modify_file',
    description: `Modify: ${path.basename(filePath)}`,
    details: `${summary}\n${diff}`,
    risk: changes > 10 ? 'high' : changes > 3 ? 'medium' : 'low',
    diffSummary: plainDiff || 'Content changed (structure differs)',
    changedLines: changes,
    diff: {
      path: filePath,
      ...(cappedOld.text !== undefined ? { oldText: cappedOld.text } : {}),
      ...(cappedNew.text !== undefined ? { newText: cappedNew.text } : {}),
      ...(cappedOld.truncated || cappedNew.truncated ? { truncated: true } : {}),
    },
  };
}

export async function showDiffAndApprove(filePath: string, newContent: string): Promise<boolean> {
  const built = buildFileDiffApproval(filePath, newContent);
  return requireApproval({
    type: built.type,
    description: built.description,
    details: built.details,
    risk: built.risk,
  });
}

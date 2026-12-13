import chalk from 'chalk';
import type { RuntimeEvent } from '../events/types';
import type { JobResult } from '../cil/job-loop';
import { stageForEvent } from '../ui/supernova';
import { stripAnsi, truncateText } from '../ui/terminal-text';
import { theme } from '../ui/theme';
import type { ApprovalPortRequest } from '../utils/approval-port';
import { resolveDisplayMode, type DisplayMode } from '../ui/display-mode';

/**
 * Scrollback presenter (P3-02, ADR 0001): the single run renderer.
 *
 * Consumes RuntimeEvents and generation tokens and writes plain
 * scrollback lines to an injected stream — no alt-screen, no cell
 * buffer, no cursor hiding. Token text is buffered per attempt by the
 * loop (retries never replay) and flushed here per completed line,
 * which is the honest granularity the pipeline actually delivers.
 * Approvals/steering/print-mode land on this same seam (P3-08/10/13).
 */

export interface DisplayContext {
  stdin: NodeJS.ReadStream;
  stdout: NodeJS.WriteStream;
  columns: number;
  rows: number;
  isTTY: boolean;
  env: NodeJS.ProcessEnv;
  /** Resolved display mode (color/motion/surface); computed from env+isTTY when omitted. */
  mode?: DisplayMode;
}

export function resolveDisplayContext(overrides: Partial<DisplayContext> = {}): DisplayContext {
  const base: DisplayContext = {
    stdin: process.stdin,
    stdout: process.stdout,
    columns: process.stdout.columns ?? 80,
    rows: process.stdout.rows ?? 24,
    isTTY: Boolean(process.stdout.isTTY && process.stdin.isTTY),
    env: process.env,
    ...overrides,
  };
  if (!base.mode) {
    base.mode = resolveDisplayMode(base.env, { isTTY: base.isTTY });
  }
  return base;
}

/**
 * Consolidated tool-markup scrub (formerly three near-identical copies
 * in v4-state/v4-workspace/execute): strips ANSI, complete and
 * unterminated TOOL_CALL blocks, stray tool/args fragments, then
 * collapses whitespace. Text-mode tool calls must never reach screens
 * or transcripts as raw markup.
 */
export function scrubToolMarkup(text: string): string {
  return stripAnsi(text)
    .replace(/<TOOL_CALL>[\s\S]*?<\/TOOL_CALL>/g, ' ')
    .replace(/TOOL_CALL:\s*\{[\s\S]*?\}(?=\s|$)/g, ' ')
    .replace(/(?:^|[\s{,])"?tool"?\s*:\s*"[^"]+"\s*,\s*"?args"?\s*:\s*\{[^}]*\}\s*\}?/g, ' ')
    .replace(
      /\b(?:read_file|write_file|list_directory|grep_search|search_files|web_search|crawl_url|run_command)"\s*,\s*"?args"?\s*:\s*\{[^}]*\}\s*\}?/g,
      ' ',
    )
    .replace(/<TOOL_CALL>[\s\S]*$/g, ' ')
    .replace(/TOOL_CALL:\s*\{[\s\S]*$/g, ' ')
    .replace(/(?:^|[\s{,])"?tool"?\s*:\s*"[^"]+"\s*,\s*"?args"?\s*:\s*\{[\s\S]*$/g, ' ')
    .replace(
      /\b(?:read_file|write_file|list_directory|grep_search|search_files|web_search|crawl_url|run_command)"\s*,\s*"?args"?\s*:\s*\{[\s\S]*$/g,
      ' ',
    )
    .replace(/\{[^\n{}]*"tool"[^\n{}]*"args"[\s\S]*$/g, ' ')
    .replace(/<\/?TOOL_CALL>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ExecuteStartInfo {
  goal: string;
  model: string;
  sessionId: string;
  journalPath: string;
  askMode: boolean;
  dryRun: boolean;
}

export class ScrollbackPresenter {
  private tokenBuffer = '';
  private readonly mode: DisplayMode;

  constructor(private readonly ctx: DisplayContext) {
    this.mode = ctx.mode ?? resolveDisplayMode(ctx.env, { isTTY: ctx.isTTY });
  }

  renderStart(info: ExecuteStartInfo): void {
    if (this.mode.surface === 'screen-reader') {
      const lines = [
        '',
        'CodeThon Auto Runtime',
        `Goal: ${truncateText(info.goal, 100)}`,
        `Model: ${info.model}`,
        `Session: ${info.sessionId}`,
        `Journal: ${info.journalPath}`,
        `Approvals: ${info.askMode ? 'on' : 'off'}`,
        `Dry run: ${info.dryRun ? 'on' : 'off'}`,
        '',
      ];
      this.writeBlock(lines.join('\n') + '\n');
      return;
    }
    const border = theme.style('│', 'border');
    const row = (label: string, value: string): string =>
      `  ${border} ${theme.style(label.padEnd(10), 'textDim')}${value}`;
    const lines = [
      '',
      `  ${theme.style('◆ CodeThon Auto Runtime', 'accent', 'bold')}`,
      row('Goal', truncateText(info.goal, 72)),
      row('Model', info.model),
      row('Session', info.sessionId),
      row('Journal', info.journalPath),
      row('Approvals', info.askMode ? 'on' : 'off'),
      row('Dry Run', info.dryRun ? 'on' : 'off'),
      `  ${theme.style('─ Live Activity', 'border')}`,
      '',
    ];
    this.writeBlock(lines.join('\n') + '\n');
  }

  renderEvent(event: RuntimeEvent, startMs: number): void {
    this.writeLine(this.formatEventLine(event, startMs));
  }

  /** Buffer generation tokens; flush each completed (scrubbed) line as it completes. Screen-reader mode buffers to milestones (#105). */
  writeToken(text: string): void {
    this.tokenBuffer += text;
    if (this.mode.surface === 'screen-reader') return;
    let idx = this.tokenBuffer.indexOf('\n');
    while (idx >= 0) {
      const line = this.tokenBuffer.slice(0, idx);
      this.tokenBuffer = this.tokenBuffer.slice(idx + 1);
      const clean = scrubToolMarkup(line);
      if (clean) this.writeLine(clean);
      idx = this.tokenBuffer.indexOf('\n');
    }
  }

  flushTokens(): void {
    const clean = scrubToolMarkup(this.tokenBuffer);
    this.tokenBuffer = '';
    if (clean) this.writeLine(clean);
  }

  /** +/- lines derived from a structured diff payload (#161), same naive index comparison as the summary builder. */
  private structuredDiffLines(req: ApprovalPortRequest): string[] | null {
    if (!req.diff) return null;
    const oldLines = (req.diff.oldText ?? '').split('\n');
    const newLines = (req.diff.newText ?? '').split('\n');
    const out: string[] = [];
    let changes = 0;
    for (let i = 0; i < Math.max(oldLines.length, newLines.length); i++) {
      if (oldLines[i] !== newLines[i]) {
        if (out.length < 30) {
          if (oldLines[i] !== undefined) out.push(`- ${oldLines[i]}`);
          if (newLines[i] !== undefined) out.push(`+ ${newLines[i]}`);
        }
        changes++;
      }
    }
    if (changes > 15 && out.length >= 30) out.push(`... and ${changes - 15} more changes`);
    if (req.diff.truncated) out.push('... (diff truncated)');
    return out;
  }

  /** Live approval prompt (P3-08): the answer itself is read by the run input arbiter, not the presenter. */
  renderApprovalRequest(req: ApprovalPortRequest): void {
    const diffLines = this.structuredDiffLines(req) ?? (req.diffSummary ? req.diffSummary.split('\n') : []);
    const lines: Array<string | null> = [
      `  ◆ Approval needed — ${req.tool} (${req.risk})`,
      req.targetPath ? `  ${truncateText(req.targetPath, 100)}` : null,
      req.command ? `  $ ${truncateText(req.command, 100)}` : null,
      ...diffLines.slice(0, 30).map((l) => (this.mode.surface === 'screen-reader' ? `  ${l}` : `  │ ${l}`)),
      '  [y] approve · [always] approve + remember · [reject-all] reject all · anything else rejects',
    ];
    this.writeBlock(lines.filter(Boolean).join('\n') + '\n');
  }

  renderSteeringQueued(text: string): void {
    this.writeLine(`◆ Steering queued (takes effect at next step): ${truncateText(scrubToolMarkup(text), 80)}`);
  }

  renderSteeringRejected(text: string): void {
    this.writeLine(`◆ Steering rejected (queue full or too long): ${truncateText(scrubToolMarkup(text), 80)}`);
  }

  renderReceipt(result: JobResult, journalPath: string): void {
    this.flushTokens();
    const receipt = result.receipt;
    const lines: string[] = [
      '',
      `  ${theme.style(result.success ? 'Completion Receipt' : 'Incomplete Run', 'accent', 'bold')}`,
      `  ${theme.style('Journal', 'textDim')}   ${journalPath}`,
    ];
    if (receipt?.reason) {
      lines.push(`  ${theme.style('Reason', 'textDim')}    ${receipt.reason.replace(/_/g, ' ')}`);
    }
    const artifacts = receipt?.artifacts?.filter((a) => !a.dryRun) ?? [];
    if (artifacts.length > 0) {
      lines.push(
        `  ${theme.style('Delivered', 'textDim')} ${artifacts
          .map((a) => {
            const size = a.bytes == null ? '' : ` (${a.bytes.toLocaleString()} bytes)`;
            return `${truncateText(a.path, 52)}${size}`;
          })
          .join(', ')}`,
      );
    }
    const checks = receipt?.checks?.filter((c) => c.success).slice(-5) ?? [];
    if (checks.length > 0) {
      lines.push(
        `  ${theme.style('Evidence', 'textDim')}  ${checks.map((c) => `${c.label}: ${truncateText(c.detail, 42)}`).join(' | ')}`,
      );
    }
    const usage = result.usage;
    if (usage && usage.totalTokens > 0) {
      lines.push(
        `  ${theme.style('Tokens', 'textDim')}    ${usage.promptTokens} in · ${usage.completionTokens} out · $${usage.costUsd.toFixed(4)}${usage.estimated ? ' (estimated)' : ''}`,
      );
    } else {
      lines.push(`  ${theme.style('Tokens', 'textDim')}    unavailable (provider did not report usage)`);
    }
    if (result.summary) {
      const clean = scrubToolMarkup(result.summary);
      if (clean) {
        lines.push('', `  ${clean}`);
      }
    }
    lines.push('');
    this.writeBlock(lines.join('\n') + '\n');
  }

  /** Same line format the legacy line mode used (supernova renderRuntimeEventLine), as a pure string. */
  formatEventLine(event: RuntimeEvent, startMs: number): string {
    if (this.mode.surface === 'screen-reader') {
      const stage = stageForEvent(event);
      const type = event.type.toLowerCase().replace(/_/g, ' ');
      return `  ${stage} ${type}: ${truncateText(event.message, 120)}`;
    }
    const elapsed = Math.max(0, Math.floor((Date.parse(event.timestamp) - startMs) / 1000));
    const time = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
    const stage = stageForEvent(event).padEnd(8);
    const target = event.target ? chalk.hex('#899691')(` -> ${truncateText(event.target, 38)}`) : '';
    const type = event.type.toLowerCase().replace(/_/g, ' ');
    const color = event.type.endsWith('FAILED')
      ? chalk.hex('#ff5c7a')
      : event.type === 'TASK_COMPLETED' || event.type === 'FILE_UPDATED' || event.type === 'RECEIPT_CREATED'
        ? chalk.hex('#82f7a6')
        : event.type === 'CHECKPOINT_CREATED' || event.type === 'MODEL_CALLED'
          ? chalk.hex('#899691')
          : chalk.hex('#74d7ff');
    return `  ${chalk.hex('#899691')(time.padStart(5))} ${chalk.hex('#d7a3ff')(stage)} ${color(type.padEnd(21))} ${truncateText(event.message, 78)}${target}`;
  }

  private writeLine(line: string): void {
    this.writeRaw(line + '\n');
  }

  private writeBlock(text: string): void {
    this.writeRaw(text.endsWith('\n') ? text : text + '\n');
  }

  private writeRaw(text: string): void {
    this.ctx.stdout.write(this.mode.color ? text : stripAnsi(text));
  }
}

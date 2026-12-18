import type { RuntimeEvent } from '../events/types';
import type { JobResult } from '../cil/job-loop';
import { stageForEvent } from '../ui/supernova';
import { stripAnsi, truncateText } from '../ui/terminal-text';
import { theme } from '../ui/theme';
import type { ApprovalPortRequest } from '../utils/approval-port';
import { resolveDisplayMode, type DisplayMode } from '../ui/display-mode';
import { scrubToolMarkup, type DisplayContext, type ExecuteStartInfo } from './scrollback-presenter';

/**
 * Fullscreen execute presenter (#171 spike, adopted opt-in in #201
 * per ADR 0004 verdict): an alt-screen renderer over the SAME seams
 * as the scrollback presenter (DisplayContext injection, RuntimeEvent
 * stream, approval/steering renders, display modes). Scrollback
 * remains the default (ADR 0001); fullscreen engages only via
 * CODETHON_TUI=fullscreen or an explicit --tui flag, and never in
 * --print mode. The completion receipt is left in scrollback on exit.
 */

export const FULLSCREEN_FLAG_ENV = 'CODETHON_TUI';

export function isFullscreenPrototypeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env[FULLSCREEN_FLAG_ENV] === 'fullscreen';
}

/**
 * Presenter selection (#201): fullscreen only when explicitly opted in
 * (env or --tui flag) and never in print mode (stdout contract).
 */
export function shouldUseFullscreenPresenter(opts: {
  printMode: boolean;
  tuiFlag?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (opts.printMode) return false;
  return opts.tuiFlag === true || isFullscreenPrototypeEnabled(opts.env ?? process.env);
}

export interface FullscreenFrameState {
  goal?: string;
  model?: string;
  /** Formatted event/token lines, oldest first. */
  log: string[];
  approval?: { tool: string; risk: string; description: string; targetPath?: string; command?: string };
  steeringQueued: number;
  receipt?: { success: boolean; summary: string };
}

export function createFullscreenFrameState(): FullscreenFrameState {
  return { log: [], steeringQueued: 0 };
}

function padLine(line: string, width: number): string {
  const plain = stripAnsi(line);
  if (plain.length >= width) return truncateText(line, width);
  return line + ' '.repeat(width - plain.length);
}

/**
 * Pure frame renderer: header / event-log pane / optional approval
 * pane / status bar, sized to (columns × rows). Screen-reader mode
 * returns plain type-named lines with no box drawing (ADR 0001 a11y
 * contract); color follows the resolved display mode via theme.
 */
export function renderFullscreenLines(
  state: FullscreenFrameState,
  size: { columns: number; rows: number },
  mode: DisplayMode,
): string[] {
  const width = Math.max(20, size.columns);
  const height = Math.max(6, size.rows);
  if (mode.surface === 'screen-reader') {
    return [
      `CodeThon Auto Runtime`,
      `Goal: ${truncateText(state.goal ?? '', 100)}`,
      `Model: ${state.model ?? ''}`,
      ...state.log.slice(-Math.max(0, height - 4)),
    ];
  }

  const header = theme.style('◆ CodeThon fullscreen prototype', 'accent', 'bold');
  const sub = `Goal: ${truncateText(state.goal ?? '', Math.max(10, width - 12))}   Model: ${truncateText(state.model ?? '', 30)}`;
  const lines: string[] = [header, theme.style(sub, 'textDim'), theme.style('─'.repeat(width), 'border')];

  const approvalLines: string[] = [];
  if (state.approval) {
    approvalLines.push(
      theme.style(`◆ Approval needed — ${state.approval.tool} (${state.approval.risk})`, 'warning', 'bold'),
    );
    if (state.approval.targetPath) approvalLines.push(truncateText(state.approval.targetPath, width - 2));
    if (state.approval.command) approvalLines.push(truncateText(`$ ${state.approval.command}`, width - 2));
    approvalLines.push('[y] approve · [always] remember · anything else rejects');
    approvalLines.push(theme.style('─'.repeat(width), 'border'));
  }

  const status = state.receipt
    ? state.receipt.success
      ? `DONE — ${truncateText(state.receipt.summary, Math.max(10, width - 12))}`
      : `FAILED — ${truncateText(state.receipt.summary, Math.max(10, width - 12))}`
    : `${state.log.length} event(s) · steering queued: ${state.steeringQueued}${state.approval ? ' · approval pending' : ''}`;
  const statusLines = 1;
  const logCapacity = Math.max(1, height - lines.length - approvalLines.length - statusLines);
  const visibleLog = state.log.slice(-logCapacity);
  while (visibleLog.length < logCapacity) visibleLog.unshift('');

  return [
    ...lines,
    ...visibleLog.map((l) => truncateText(l, width)),
    ...approvalLines,
    theme.style(padLine(status, width), 'textDim'),
  ].map((l) => padLine(l, width));
}

export class FullscreenPrototypePresenter {
  private readonly mode: DisplayMode;
  private readonly state: FullscreenFrameState = createFullscreenFrameState();
  private tokenBuffer = '';
  private enteredAltScreen = false;
  private disposed = false;
  private startMs = 0;

  constructor(private readonly ctx: DisplayContext) {
    this.mode = ctx.mode ?? resolveDisplayMode(ctx.env, { isTTY: ctx.isTTY });
  }

  /** Degraded = no alt-screen: plain scrollback lines (screen-reader, dumb, non-TTY). */
  private get degraded(): boolean {
    return this.mode.surface === 'screen-reader' || !this.ctx.isTTY;
  }

  private write(raw: string): void {
    this.ctx.stdout.write(raw);
  }

  private renderFrame(): void {
    if (this.disposed || this.degraded) return; // plain paths write directly below; disposed after receipt
    const lines = renderFullscreenLines(this.state, { columns: this.ctx.columns, rows: this.ctx.rows }, this.mode);
    if (!this.mode.color) {
      this.write(lines.map((l) => stripAnsi(l)).join('\r\n') + '\r\n');
      return;
    }
    if (!this.enteredAltScreen) {
      this.enteredAltScreen = true;
      this.write('\x1b[?1049h');
    }
    this.write('\x1b[H' + lines.join('\r\n\x1b[K') + '\r\n');
  }

  private writePlainLine(line: string): void {
    this.write(line + '\n');
  }

  private formatEventLine(event: RuntimeEvent): string {
    if (this.mode.surface === 'screen-reader') {
      const stage = stageForEvent(event);
      const type = event.type.toLowerCase().replace(/_/g, ' ');
      return `  ${stage} ${type}: ${truncateText(event.message, 120)}`;
    }
    const elapsed = Math.max(0, Math.floor((Date.parse(event.timestamp) - this.startMs) / 1000));
    const time = elapsed < 60 ? `${elapsed}s` : `${Math.floor(elapsed / 60)}m ${elapsed % 60}s`;
    const stage = stageForEvent(event).padEnd(8);
    return `  ${stage} ${time.padStart(4)}  ${truncateText(event.message, 100)}`;
  }

  renderStart(info: ExecuteStartInfo): void {
    this.startMs = Date.now();
    this.state.goal = info.goal;
    this.state.model = info.model;
    if (this.degraded) {
      this.writePlainLine(`CodeThon Auto Runtime — Goal: ${truncateText(info.goal, 100)} · Model: ${info.model}`);
      return;
    }
    this.renderFrame();
  }

  renderEvent(event: RuntimeEvent, _startMs: number): void {
    const line = this.formatEventLine(event);
    if (this.degraded) {
      this.writePlainLine(line);
      return;
    }
    this.state.log.push(line);
    this.renderFrame();
  }

  writeToken(text: string): void {
    this.tokenBuffer += text;
    if (this.mode.surface === 'screen-reader') return;
    const lines: string[] = [];
    let idx = this.tokenBuffer.indexOf('\n');
    while (idx >= 0) {
      const line = this.tokenBuffer.slice(0, idx);
      this.tokenBuffer = this.tokenBuffer.slice(idx + 1);
      const clean = scrubToolMarkup(line);
      if (clean) lines.push(clean);
      idx = this.tokenBuffer.indexOf('\n');
    }
    if (lines.length === 0) return;
    if (this.degraded) {
      for (const line of lines) this.writePlainLine(line);
      return;
    }
    this.state.log.push(...lines);
    this.renderFrame();
  }

  flushTokens(): void {
    const clean = scrubToolMarkup(this.tokenBuffer);
    this.tokenBuffer = '';
    if (!clean) return;
    if (this.degraded) {
      this.writePlainLine(clean);
      return;
    }
    this.state.log.push(clean);
    this.renderFrame();
  }

  renderApprovalRequest(req: ApprovalPortRequest): void {
    this.state.approval = {
      tool: req.tool,
      risk: req.risk,
      description: req.description,
      targetPath: req.targetPath,
      command: req.command,
    };
    if (this.degraded) {
      this.writePlainLine(`◆ Approval needed — ${req.tool} (${req.risk}): ${truncateText(req.description, 100)}`);
      return;
    }
    this.renderFrame();
  }

  renderSteeringQueued(text: string): void {
    this.state.steeringQueued++;
    if (this.degraded) {
      this.writePlainLine(`◆ Steering queued: ${truncateText(scrubToolMarkup(text), 80)}`);
      return;
    }
    this.renderFrame();
  }

  renderSteeringRejected(text: string): void {
    if (this.degraded) {
      this.writePlainLine(`◆ Steering rejected: ${truncateText(scrubToolMarkup(text), 80)}`);
      return;
    }
    this.renderFrame();
  }

  renderReceipt(result: JobResult, journalPath: string): void {
    this.flushTokens();
    this.state.approval = undefined;
    this.state.receipt = { success: result.success, summary: result.summary ?? '' };
    if (this.degraded) {
      this.writePlainLine(`◆ ${result.success ? 'DONE' : 'FAILED'} — ${truncateText(result.summary ?? '', 120)}`);
      this.writePlainLine(`Journal: ${journalPath}`);
      return;
    }
    this.renderFrame();
    // Exit alt-screen, then leave the receipt in scrollback (the
    // ADR 0001 lesson: completions must survive the renderer).
    this.dispose();
    this.writePlainLine(`◆ ${result.success ? 'DONE' : 'FAILED'} — ${truncateText(result.summary ?? '', 120)}`);
    this.writePlainLine(`Journal: ${journalPath}`);
  }

  /** Leave alt-screen exactly once (idempotent). */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.state.approval = undefined;
    if (this.enteredAltScreen) {
      this.write('\x1b[?1049l');
      this.enteredAltScreen = false;
    }
  }
}

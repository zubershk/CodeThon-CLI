import crypto from 'crypto';
import { requireApproval } from './approval';

/**
 * ApprovalPort (P3-08, ADR 0001 seam): the single approval decision
 * point for tool execution. The default CLI port preserves the legacy
 * fail-closed semantics exactly (non-TTY denies instantly without
 * consuming piped input; only y/yes approves; EOF denies). AgentRuntime
 * supplies a live port that emits APPROVAL_REQUESTED/GRANTED/DENIED
 * events and answers through the run's input arbiter + presenter.
 */

export type ApprovalRisk = 'low' | 'medium' | 'high';

export interface ApprovalPortRequest {
  id: string;
  tool: string;
  permission?: 'read' | 'write' | 'execute' | 'network' | 'interaction';
  risk: ApprovalRisk;
  targetPath?: string;
  command?: string;
  description: string;
  details: string;
  /** Plain-text capped diff (no ANSI) for journal/presenter rendering. */
  diffSummary?: string;
}

export interface ApprovalPort {
  request(req: ApprovalPortRequest, signal?: AbortSignal): Promise<boolean>;
}

export function newApprovalId(): string {
  return `appr-${crypto.randomBytes(4).toString('hex')}`;
}

export class CliApprovalPort implements ApprovalPort {
  async request(req: ApprovalPortRequest, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) return false;
    const details = req.diffSummary && !req.details.includes(req.diffSummary)
      ? `${req.details}\n${req.diffSummary}`
      : req.details;
    const pending = requireApproval({
      type: req.tool === 'run_command' ? 'command' : req.targetPath ? 'modify_file' : 'write_file',
      description: req.description,
      details,
      risk: req.risk,
    });
    if (!signal) return pending;
    return Promise.race([
      pending,
      new Promise<boolean>(resolve => {
        if (signal.aborted) resolve(false);
        else signal.addEventListener('abort', () => resolve(false), { once: true });
      }),
    ]);
  }
}

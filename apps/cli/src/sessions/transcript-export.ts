import type { LoadedSession, SessionRecord } from './session-store';
import { stripAnsi, truncateText } from '../ui/terminal-text';

/**
 * Pure transcript exporter (P3-14, #107): session-store records ->
 * markdown|json string. Source of truth is the session store (already
 * redacted/truncated at write time — export inherits that redaction,
 * it is not raw tool output). No I/O here; the command layer owns
 * stdout/file handling so this stays golden-testable.
 */

export type TranscriptFormat = 'md' | 'json';

export interface TranscriptUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  costUsd: number;
  estimated: boolean;
}

export interface TranscriptArtifact {
  path: string;
  bytes?: number;
  dryRun?: boolean;
}

export interface TranscriptCheck {
  tool?: string;
  label?: string;
  success: boolean;
  detail?: string;
}

export interface Transcript {
  meta: LoadedSession['meta'];
  records: SessionRecord[];
  corruptLines: number;
  tornTail: boolean;
  usage: TranscriptUsage;
  artifacts: TranscriptArtifact[];
  checks: TranscriptCheck[];
  errors: string[];
  goal: string | null;
  durationMs: number;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

/** Sum every `usage` record (the same accounting execute resume uses, #73/#78). */
export function summarizeUsage(records: SessionRecord[]): TranscriptUsage {
  const totals: TranscriptUsage = {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    costUsd: 0,
    estimated: false,
  };
  for (const rec of records) {
    if (rec.type !== 'usage') continue;
    totals.promptTokens += num(rec.data.promptTokens);
    totals.completionTokens += num(rec.data.completionTokens);
    totals.totalTokens += num(rec.data.totalTokens);
    totals.costUsd += num(rec.data.costUsd);
    if (rec.data.estimated === true) totals.estimated = true;
  }
  return totals;
}

function snapshotFrom(
  data: Record<string, unknown>,
): { artifacts: TranscriptArtifact[]; checks: TranscriptCheck[]; errors: string[] } | null {
  const snap = (data.snapshot ?? data.receipt) as Record<string, unknown> | undefined;
  if (!snap || typeof snap !== 'object') return null;
  const artifacts = Array.isArray(snap.artifacts)
    ? snap.artifacts.filter((a) => a && typeof a === 'object').map((a) => a as TranscriptArtifact)
    : [];
  const checks = Array.isArray(snap.checks)
    ? snap.checks.filter((c) => c && typeof c === 'object').map((c) => c as TranscriptCheck)
    : [];
  const errors = Array.isArray(snap.errors) ? (snap.errors.filter((e) => typeof e === 'string') as string[]) : [];
  if (artifacts.length === 0 && checks.length === 0 && errors.length === 0 && snap.toolCount === undefined) return null;
  return { artifacts, checks, errors };
}

/** Latest ledger snapshot (artifacts/checks/errors) across checkpoint-bearing records. */
export function latestSnapshot(records: SessionRecord[]): {
  artifacts: TranscriptArtifact[];
  checks: TranscriptCheck[];
  errors: string[];
} {
  for (let i = records.length - 1; i >= 0; i--) {
    const found = snapshotFrom(records[i].data);
    if (found) return found;
  }
  return { artifacts: [], checks: [], errors: [] };
}

export function transcriptGoal(loaded: LoadedSession): string | null {
  for (let i = loaded.records.length - 1; i >= 0; i--) {
    const goal = str(loaded.records[i].data.goal);
    if (goal) return goal;
  }
  return loaded.meta.title;
}

export function buildTranscript(loaded: LoadedSession): Transcript {
  const snap = latestSnapshot(loaded.records);
  const created = Date.parse(loaded.meta.createdAt);
  const updated = Date.parse(loaded.meta.updatedAt);
  return {
    meta: loaded.meta,
    records: loaded.records,
    corruptLines: loaded.corruptLines,
    tornTail: loaded.tornTail,
    usage: summarizeUsage(loaded.records),
    artifacts: snap.artifacts,
    checks: snap.checks,
    errors: snap.errors,
    goal: transcriptGoal(loaded),
    durationMs: Number.isFinite(created) && Number.isFinite(updated) && updated >= created ? updated - created : 0,
  };
}

function fmtDuration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

function indentBlock(text: string, prefix = '  '): string {
  return text
    .split('\n')
    .map((l) => `${prefix}${l}`)
    .join('\n');
}

/** One timeline line (plus indented continuation for multiline content) per record. */
export function timelineLines(records: SessionRecord[]): string[] {
  const lines: string[] = [];
  for (const rec of records) {
    const head = `- [seq ${rec.seq} · ${rec.ts}] ${rec.type}`;
    const data = rec.data ?? {};
    switch (rec.type) {
      case 'message': {
        const role = str(data.role) || 'message';
        const content = stripAnsi(str(data.content));
        lines.push(`${head} — **${role}**`);
        if (content) lines.push(indentBlock(truncateText(content, 4000)));
        break;
      }
      case 'usage': {
        lines.push(
          `${head} — +${num(data.promptTokens)} prompt / +${num(data.completionTokens)} completion tokens${data.iteration !== undefined ? ` (iteration ${data.iteration})` : ''}`,
        );
        break;
      }
      case 'checkpoint':
      case 'runtime-checkpoint': {
        const snap = snapshotFrom(data);
        const bits = [
          data.iteration !== undefined ? `iteration ${data.iteration}` : null,
          snap ? `${snap.artifacts.length} artifact(s), ${snap.checks.length} check(s)` : null,
          str(data.goal) ? `goal: ${truncateText(str(data.goal), 80)}` : null,
        ]
          .filter(Boolean)
          .join('; ');
        lines.push(bits ? `${head} — ${bits}` : head);
        break;
      }
      case 'compaction': {
        const bits = [
          num(data.droppedMessages) ? `dropped ${num(data.droppedMessages)} message(s)` : null,
          str(data.summary) ? truncateText(str(data.summary).split('\n')[0], 120) : null,
        ]
          .filter(Boolean)
          .join('; ');
        lines.push(bits ? `${head} — ${bits}` : head);
        break;
      }
      default: {
        const text =
          str(data.message) || str(data.description) || str(data.summary) || str(data.text) || str(data.error);
        if (text) {
          lines.push(`${head} — ${truncateText(stripAnsi(text), 200)}`);
        } else {
          const keys = Object.keys(data).filter(
            (k) => k !== 'snapshot' && k !== 'conversation' && k !== 'projectContext',
          );
          lines.push(keys.length ? `${head} — keys: ${keys.join(', ')}` : head);
        }
      }
    }
  }
  return lines;
}

export function formatTranscriptMarkdown(t: Transcript): string {
  const m = t.meta;
  const lines: string[] = [];
  lines.push(`# CodeThon session transcript`);
  lines.push('');
  lines.push(`- Session: ${m.sessionId}`);
  lines.push(`- Kind: ${m.kind}`);
  lines.push(`- Status: ${m.status}`);
  lines.push(`- Created: ${m.createdAt}`);
  lines.push(`- Updated: ${m.updatedAt}`);
  lines.push(`- Duration: ${fmtDuration(t.durationMs)}`);
  lines.push(`- Records: ${t.records.length}`);
  if (t.goal) lines.push(`- Goal: ${truncateText(t.goal, 200)}`);
  lines.push('');
  if (t.corruptLines > 0 || t.tornTail) {
    lines.push(
      `> Note: ${t.corruptLines} unreadable line(s) were quarantined during load${t.tornTail ? ' and the events file ends in a torn tail' : ''}; this export covers the readable records only.`,
    );
    lines.push('');
  }
  lines.push(`## Usage`);
  lines.push('');
  lines.push(`- Prompt tokens: ${t.usage.promptTokens}`);
  lines.push(`- Completion tokens: ${t.usage.completionTokens}`);
  lines.push(`- Total tokens: ${t.usage.totalTokens}`);
  lines.push(`- Cost (USD): $${t.usage.costUsd.toFixed(4)}${t.usage.estimated ? ' (estimated)' : ''}`);
  lines.push('');
  lines.push(`## Artifacts`);
  lines.push('');
  if (t.artifacts.length === 0) {
    lines.push('None recorded.');
  } else {
    for (const a of t.artifacts) {
      lines.push(`- ${a.path}${a.bytes !== undefined ? ` (${a.bytes} bytes)` : ''}${a.dryRun ? ' (dry run)' : ''}`);
    }
  }
  lines.push('');
  lines.push(`## Checks`);
  lines.push('');
  if (t.checks.length === 0) {
    lines.push('None recorded.');
  } else {
    for (const c of t.checks) {
      const label = c.label || c.tool || 'check';
      lines.push(`- ${c.success ? 'pass' : 'FAIL'}: ${label}${c.detail ? ` — ${truncateText(c.detail, 160)}` : ''}`);
    }
  }
  if (t.errors.length > 0) {
    lines.push('');
    lines.push(`## Errors`);
    lines.push('');
    for (const e of t.errors) lines.push(`- ${truncateText(e, 200)}`);
  }
  lines.push('');
  lines.push(`## Timeline`);
  lines.push('');
  if (t.records.length === 0) {
    lines.push('No records.');
  } else {
    lines.push(...timelineLines(t.records));
  }
  lines.push('');
  return lines.join('\n');
}

/** JSON export: {meta, records} as stored plus derived summaries. Deterministic (no export timestamp). */
export function formatTranscriptJson(t: Transcript): string {
  return (
    JSON.stringify(
      {
        meta: t.meta,
        records: t.records,
        corruptLines: t.corruptLines,
        tornTail: t.tornTail,
        usage: t.usage,
        artifacts: t.artifacts,
        checks: t.checks,
        errors: t.errors,
        goal: t.goal,
        durationMs: t.durationMs,
      },
      null,
      2,
    ) + '\n'
  );
}

export function formatTranscript(t: Transcript, format: TranscriptFormat): string {
  return format === 'json' ? formatTranscriptJson(t) : formatTranscriptMarkdown(t);
}

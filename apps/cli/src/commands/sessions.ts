import path from 'path';
import type { CommandResult } from '@codethon/shared-types';
import { SessionStore } from '../sessions/session-store';
import { buildTranscript, formatTranscript, type TranscriptFormat } from '../sessions/transcript-export';
import { writeFileAtomic } from '../utils/file-utils';
import { logger } from '../utils';

export interface SessionsExportOptions {
  format?: string;
  out?: string;
}

/** Parse `--format md|json` / `--out <file>` (also `--flag=value`) plus first positional = session id. */
export function parseExportArgs(args: string[]): { sessionId?: string; format: string; out?: string } {
  let sessionId: string | undefined;
  let format = 'md';
  let out: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--format') {
      format = args[++i] ?? format;
      continue;
    }
    if (arg.startsWith('--format=')) {
      format = arg.slice('--format='.length);
      continue;
    }
    if (arg === '--out') {
      out = args[++i];
      continue;
    }
    if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length);
      continue;
    }
    if (!arg.startsWith('-') && !sessionId) sessionId = arg;
  }
  return { sessionId, format, out };
}

/**
 * Export one session transcript from the session store (#107):
 * markdown|json to stdout, or atomically (temp+rename via
 * writeFileAtomic) to the user-chosen --out path. Export content
 * inherits the store's write-time redaction/truncation.
 */
export async function sessionsExportCommand(
  sessionId?: string,
  options: SessionsExportOptions = {},
): Promise<CommandResult> {
  const format = (options.format ?? 'md') as string;
  if (format !== 'md' && format !== 'json') {
    logger.warn(`Invalid --format "${format}". Expected "md" or "json".`);
    return { success: false, message: `Invalid --format "${format}". Expected "md" or "json".` };
  }
  if (!sessionId) {
    logger.warn('Usage: ct sessions export <session-id> [--format md|json] [--out <file>]');
    return { success: false, message: 'Missing session id for export' };
  }
  const store = new SessionStore();
  const loaded = store.loadSession(sessionId);
  if (!loaded) {
    logger.warn(`Session not found: ${sessionId}`);
    return { success: false, message: `Session not found: ${sessionId}` };
  }
  const content = formatTranscript(buildTranscript(loaded), format as TranscriptFormat);
  if (options.out) {
    const outPath = path.resolve(options.out);
    writeFileAtomic(outPath, content);
    logger.info(`Exported session ${sessionId} (${format}) to ${outPath}`);
    return {
      success: true,
      message: `Exported session ${sessionId} (${format}) to ${outPath}`,
      data: { sessionId, format, out: outPath, bytes: content.length },
    };
  }
  process.stdout.write(content.endsWith('\n') ? content : `${content}\n`);
  return {
    success: true,
    message: `Exported session ${sessionId} (${format})`,
    data: { sessionId, format, bytes: content.length },
  };
}

function pruneSessions(): CommandResult {
  const store = new SessionStore();
  const report = store.pruneSessions();
  if (report.removed.length) {
    logger.info(`Pruned ${report.removed.length} expired terminal session(s).`);
  } else {
    logger.info('No sessions eligible for pruning (terminal, older than 90 days or beyond the newest 500).');
  }
  return { success: true, message: `Pruned ${report.removed.length} session(s)`, data: { prune: report } };
}

function listSessions(): CommandResult {
  const store = new SessionStore();
  const sessions = store.listSessions();
  if (!sessions.length) {
    logger.info('No sessions found for this project yet. Start the REPL (ct) or run an execution first.');
    return { success: true, message: 'No sessions found', data: { sessions: [] } };
  }

  logger.info(`Sessions for this project (${sessions.length}):`);
  for (const s of sessions.slice(0, 50)) {
    const updated = s.updatedAt.slice(0, 19).replace('T', ' ');
    logger.info(
      `  ${s.sessionId}  ${s.kind}  ${s.status}  records:${s.lastSeq}  updated:${updated}  ${s.title ?? '(untitled)'}`,
    );
  }
  if (sessions.length > 50) logger.info(`  …and ${sessions.length - 50} more`);
  logger.info(
    'Resume with: ct --resume <session-id>   Fork with: ct --fork <session-id>[@<seq>]   Export with: ct sessions export <session-id>',
  );

  return { success: true, message: `${sessions.length} session(s)`, data: { sessions } };
}

/**
 * List/prune/export sessions. Dual entry shape (no forked lists, #107):
 * CLI passes a boolean prune flag; the REPL spreads word args, so
 * `export` / `--prune` arrive as leading string arguments.
 */
export async function sessionsCommand(...args: unknown[]): Promise<CommandResult> {
  if (args[0] === true || args[0] === '--prune') return pruneSessions();
  if (args[0] === 'export') {
    const parsed = parseExportArgs(args.slice(1).map(String));
    return sessionsExportCommand(parsed.sessionId, { format: parsed.format, out: parsed.out });
  }
  return listSessions();
}

/** Commander entry for `ct sessions`: [export <id>] [--prune] [--export] [--format] [--out]. */
export async function sessionsCliCommand(
  args: string[],
  opts: { prune?: boolean; export?: boolean; format?: string; out?: string },
): Promise<CommandResult> {
  if (opts.export || args[0] === 'export') {
    const sessionId = args[0] === 'export' ? args[1] : args[0];
    return sessionsExportCommand(sessionId, { format: opts.format ?? 'md', out: opts.out });
  }
  if (opts.prune || args[0] === '--prune') return pruneSessions();
  return listSessions();
}

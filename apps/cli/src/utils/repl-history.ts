import fs from 'fs';
import path from 'path';
import { getCodeThonHome } from './home';
import { warnCorrupt, writeFileAtomic } from './file-utils';
import { redactSecrets } from '../security/redact';

/**
 * Persistent REPL command history (P3-05). JSONL under CODETHON_HOME,
 * one {ts, cmd} record per line, secrets redacted before writing,
 * consecutive duplicates suppressed, capped (oldest rewritten out
 * atomically), corrupt lines tolerated and reported. This is keystroke
 * history for up-arrow recall — conversation transcripts live in the
 * session store (#77), a separate concern.
 */
export class ReplHistoryStore {
  private cache: string[] | null = null;

  constructor(
    private readonly filePath: string = path.join(getCodeThonHome(), 'repl-history.jsonl'),
    private readonly maxEntries: number = 1000,
  ) {}

  load(): string[] {
    if (this.cache) return [...this.cache];
    const entries: string[] = [];
    let corrupt = 0;
    if (fs.existsSync(this.filePath)) {
      for (const line of fs.readFileSync(this.filePath, 'utf-8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const parsed = JSON.parse(line) as { cmd?: unknown };
          if (typeof parsed.cmd === 'string' && parsed.cmd) entries.push(parsed.cmd);
          else corrupt++;
        } catch {
          corrupt++;
        }
      }
      if (corrupt > 0) warnCorrupt(`${this.filePath} (${corrupt} unreadable line(s) skipped)`);
    }
    this.cache = entries.slice(-this.maxEntries);
    return [...this.cache];
  }

  entries(): readonly string[] {
    return this.load();
  }

  append(command: string): void {
    const trimmed = command.trim();
    if (!trimmed) return;
    const stored = redactSecrets(trimmed);
    if (!stored.trim()) return;
    const current = this.load();
    if (current[current.length - 1] === stored) return;

    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.appendFileSync(this.filePath, JSON.stringify({ ts: new Date().toISOString(), cmd: stored }) + '\n', {
      encoding: 'utf-8',
      mode: 0o600,
    });
    current.push(stored);

    if (current.length > this.maxEntries) {
      const kept = current.slice(-this.maxEntries);
      writeFileAtomic(
        this.filePath,
        kept.map((c) => JSON.stringify({ ts: new Date().toISOString(), cmd: c })).join('\n') + '\n',
      );
      try {
        fs.chmodSync(this.filePath, 0o600);
      } catch {
        /* best effort (Windows) */
      }
      this.cache = kept;
    } else {
      this.cache = current;
    }
  }
}

export function createReplHistoryStore(): ReplHistoryStore {
  return new ReplHistoryStore();
}

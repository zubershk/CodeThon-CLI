import fs from 'fs';
import path from 'path';
import type { RuntimeEvent } from '../events/types';
import { warnCorrupt, writeFileAtomic } from '../utils/file-utils';
import { getCodeThonHome } from '../utils/home';

export interface ExecutionRunMeta {
  runId: string;
  goal: string;
  command: string;
  cwd: string;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'completed' | 'failed' | 'cancelled';
  summary?: string;
}

export interface ExecutionJournalPaths {
  runDir: string;
  eventsPath: string;
  metaPath: string;
  checkpointPath: string;
}

export class ExecutionJournal {
  readonly paths: ExecutionJournalPaths;

  constructor(private readonly rootDir: string, readonly meta: ExecutionRunMeta) {
    // Journals live under the user config home, not inside the project tree
    // (which would be committed by `git add .` and pollutes git status).
    // Pre-relocation journals under <cwd>/.codethon/runs remain readable
    // via the legacy fallback in list()/readEvents().
    const runDir = path.join(getCodeThonHome(), 'runs', meta.runId);
    this.paths = {
      runDir,
      eventsPath: path.join(runDir, 'events.jsonl'),
      metaPath: path.join(runDir, 'meta.json'),
      checkpointPath: path.join(runDir, 'checkpoint.json'),
    };
    fs.mkdirSync(runDir, { recursive: true });
    this.writeMeta(meta);
  }

  append(event: RuntimeEvent): void {
    fs.appendFileSync(this.paths.eventsPath, `${JSON.stringify(event)}\n`, 'utf-8');
  }

  checkpoint(data: Record<string, unknown>): void {
    const payload = {
      runId: this.meta.runId,
      savedAt: new Date().toISOString(),
      ...data,
    };
    writeFileAtomic(this.paths.checkpointPath, JSON.stringify(payload, null, 2));
  }

  complete(status: ExecutionRunMeta['status'], summary: string): void {
    this.meta.status = status;
    this.meta.summary = summary;
    this.meta.completedAt = new Date().toISOString();
    this.writeMeta(this.meta);
  }

  private writeMeta(meta: ExecutionRunMeta): void {
    writeFileAtomic(this.paths.metaPath, JSON.stringify(meta, null, 2));
  }

  static runsRoot(_cwd?: string): string {
    return path.join(getCodeThonHome(), 'runs');
  }

  private static legacyRunsRoot(cwd: string): string {
    return path.join(cwd, '.codethon', 'runs');
  }

  static list(cwd: string): ExecutionRunMeta[] {
    const byRunId = new Map<string, ExecutionRunMeta>();
    const collect = (root: string) => {
      if (!fs.existsSync(root)) return;
      for (const dirName of fs.readdirSync(root)) {
        const file = path.join(root, dirName, 'meta.json');
        if (!fs.existsSync(file)) continue;
        try {
          const meta = JSON.parse(fs.readFileSync(file, 'utf-8')) as ExecutionRunMeta;
          const key = meta.runId || dirName;
          if (!byRunId.has(key)) byRunId.set(key, meta);
        } catch {
          warnCorrupt(file);
        }
      }
    };
    collect(ExecutionJournal.runsRoot(cwd));
    collect(ExecutionJournal.legacyRunsRoot(cwd));
    return [...byRunId.values()].sort((a, b) => (b.startedAt || '').localeCompare(a.startedAt || ''));
  }

  static readEvents(cwd: string, runId: string): RuntimeEvent[] {
    let eventsPath = path.join(ExecutionJournal.runsRoot(cwd), runId, 'events.jsonl');
    if (!fs.existsSync(eventsPath)) {
      eventsPath = path.join(ExecutionJournal.legacyRunsRoot(cwd), runId, 'events.jsonl');
    }
    if (!fs.existsSync(eventsPath)) return [];
    const events: RuntimeEvent[] = [];
    let skipped = 0;
    for (const line of fs.readFileSync(eventsPath, 'utf-8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        events.push(JSON.parse(line) as RuntimeEvent);
      } catch {
        skipped++;
      }
    }
    if (skipped > 0) warnCorrupt(`${eventsPath} (${skipped} unreadable line${skipped === 1 ? '' : 's'} skipped)`);
    return events;
  }
}

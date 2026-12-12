import fs from 'fs';
import path from 'path';
import { warnCorrupt, writeFileAtomic } from '../utils/file-utils';
import { getCodeThonHome } from '../utils/home';
import { redactValue } from '../security/redact';

export interface RuntimeCheckpoint {
  runId: string;
  goal: string;
  state: string;
  iteration?: number;
  savedAt: string;
  journalDir: string;
  data?: Record<string, unknown>;
}

export class CheckpointStore {
  private readonly latestPath: string;

  constructor(private readonly cwd: string) {
    this.latestPath = path.join(getCodeThonHome(), 'latest-runtime-checkpoint.json');
  }

  private legacyPath(): string {
    return path.join(this.cwd, '.codethon', 'latest-runtime-checkpoint.json');
  }

  save(checkpoint: RuntimeCheckpoint): void {
    writeFileAtomic(this.latestPath, JSON.stringify(redactValue(checkpoint), null, 2));
  }

  loadLatest(): RuntimeCheckpoint | null {
    const file = fs.existsSync(this.latestPath) ? this.latestPath : this.legacyPath();
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf-8')) as RuntimeCheckpoint;
    } catch {
      warnCorrupt(file);
      return null;
    }
  }

  clear(): void {
    if (!fs.existsSync(this.latestPath)) return;
    fs.unlinkSync(this.latestPath);
  }
}

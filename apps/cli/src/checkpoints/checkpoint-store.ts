import fs from 'fs';
import path from 'path';
import { warnCorrupt, writeFileAtomic } from '../utils/file-utils';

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
    this.latestPath = path.join(cwd, '.codethon', 'latest-runtime-checkpoint.json');
  }

  save(checkpoint: RuntimeCheckpoint): void {
    writeFileAtomic(this.latestPath, JSON.stringify(checkpoint, null, 2));
  }

  loadLatest(): RuntimeCheckpoint | null {
    if (!fs.existsSync(this.latestPath)) return null;
    try {
      return JSON.parse(fs.readFileSync(this.latestPath, 'utf-8')) as RuntimeCheckpoint;
    } catch {
      warnCorrupt(this.latestPath);
      return null;
    }
  }

  clear(): void {
    if (!fs.existsSync(this.latestPath)) return;
    fs.unlinkSync(this.latestPath);
  }
}

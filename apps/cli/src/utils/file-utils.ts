import fs from 'fs';
import path from 'path';

export function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function warnCorrupt(filePath: string): void {
  console.error(`[codethon] warning: corrupt data in ${filePath}; skipping it instead of failing`);
}

/**
 * Write via a same-directory temp file + rename so a kill/crash mid-write
 * can never leave a half-written target behind.
 */
export function writeFileAtomic(filePath: string, content: string): void {
  ensureDir(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    fs.writeFileSync(tmpPath, content, 'utf-8');
    fs.renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      /* ignore */
    }
    throw error;
  }
}

export function readJSON<T>(filePath: string): T | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const data = fs.readFileSync(filePath, 'utf-8');
    return JSON.parse(data) as T;
  } catch {
    warnCorrupt(filePath);
    return null;
  }
}

export function writeJSON<T>(filePath: string, data: T): void {
  writeFileAtomic(filePath, JSON.stringify(data, null, 2));
}

export function readFile(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    return fs.readFileSync(filePath, 'utf-8');
  } catch {
    return null;
  }
}

export function writeFile(filePath: string, content: string): void {
  writeFileAtomic(filePath, content);
}

export function listDirs(dir: string): string[] {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((item) => {
      const stat = fs.statSync(path.join(dir, item));
      return stat.isDirectory();
    });
  } catch {
    return [];
  }
}

export function listFiles(dir: string, ext?: string): string[] {
  try {
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir).filter((item) => {
      if (ext) return item.endsWith(ext);
      return true;
    });
  } catch {
    return [];
  }
}

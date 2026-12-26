import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'node:url';
import type { CommandResult } from '@codethon/shared-types';
import { logger } from '../utils';
import { getCodeThonHome } from '../utils/home';
import { writeFileAtomic, readJSON } from '../utils/file-utils';

const SERVICE_FILE = path.join(getCodeThonHome(), 'service.json');

interface ServiceInfo {
  pid: number;
  port: number;
  startedAt: string;
}

function readServiceInfo(): ServiceInfo | null {
  return readJSON<ServiceInfo>(SERVICE_FILE);
}

function writeServiceInfo(info: ServiceInfo): void {
  writeFileAtomic(SERVICE_FILE, JSON.stringify(info, null, 2));
}

function clearServiceInfo(): void {
  try {
    if (fs.existsSync(SERVICE_FILE)) fs.unlinkSync(SERVICE_FILE);
  } catch {
    /* ignore */
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

function findServerBinary(): string {
  const candidates = [
    // Bundled layout: this module lives in dist/, so ../dist/index.js is the CLI entry.
    path.join(MODULE_DIR, '..', 'dist', 'index.js'),
    // Source layout (tsx/vitest): this module lives in src/commands/.
    path.join(MODULE_DIR, '..', '..', 'dist', 'index.js'),
    path.join(MODULE_DIR, 'index.js'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  // Fall back: try to find any dist entry point near the module.
  for (const distDir of [path.join(MODULE_DIR, '..', 'dist'), path.join(MODULE_DIR, '..', '..', 'dist')]) {
    if (fs.existsSync(distDir)) {
      const entries = fs.readdirSync(distDir);
      const indexEntry = entries.find((e) => e.startsWith('index') && e.endsWith('.js'));
      if (indexEntry) return path.join(distDir, indexEntry);
    }
  }
  // Last resort: return the expected bundled path; spawn failure is reported by the caller.
  return candidates[0];
}

export interface ServiceCommandOptions {
  /** Test seam: override the home directory. */
  homeDir?: string;
}

export async function serviceStartCommand(_opts: ServiceCommandOptions = {}): Promise<CommandResult> {
  const existing = readServiceInfo();
  if (existing && isProcessAlive(existing.pid)) {
    logger.info(`Service already running (PID ${existing.pid}, port ${existing.port})`);
    return { success: true, message: 'Service already running', data: { pid: existing.pid, port: existing.port } };
  }

  const serverPath = findServerBinary();
  const logPath = path.join(getCodeThonHome(), 'service.log');
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const logFd = fs.openSync(logPath, 'w');
  const child = spawn(process.execPath, [serverPath, 'serve'], {
    detached: true,
    // Detached-safe stdio: redirect to a log file fd instead of pipes.
    // Piped stdout/stderr would keep the parent process alive after
    // `ct service start` returns, hanging the CLI invocation.
    stdio: ['ignore', logFd, logFd],
    cwd: process.cwd(),
    env: { ...process.env, CODETHON_SERVICE: '1' },
  });
  fs.closeSync(logFd);

  child.unref();

  let spawnFailed = false;
  let exited = false;
  child.once('error', () => {
    spawnFailed = true;
  });
  child.once('exit', () => {
    exited = true;
  });

  // Poll the log file for the PORT:<port> line the server prints on startup.
  let port = -1;
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (spawnFailed) break;
    try {
      const content = fs.readFileSync(logPath, 'utf-8');
      const match = content.match(/PORT:(\d+)/);
      if (match) {
        port = parseInt(match[1], 10);
        break;
      }
    } catch {
      /* log file not written yet */
    }
    if (exited) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (port <= 0 && !exited && child.pid && isProcessAlive(child.pid)) {
    try {
      child.kill();
    } catch {
      /* best effort */
    }
  }

  if (port > 0) {
    writeServiceInfo({ pid: child.pid!, port, startedAt: new Date().toISOString() });
    logger.success(`Service started (PID ${child.pid}, port ${port})`);
    return { success: true, message: 'Service started', data: { pid: child.pid, port } };
  } else {
    logger.error('Service failed to start: no port received');
    return { success: false, message: 'Service failed to start: no port received' };
  }
}

export function serviceStopCommand(): CommandResult {
  const info = readServiceInfo();
  if (!info) {
    logger.info('No service running');
    return { success: true, message: 'No service running' };
  }

  if (!isProcessAlive(info.pid)) {
    clearServiceInfo();
    logger.info('Service was not running (stale PID file cleared)');
    return { success: true, message: 'Service was not running' };
  }

  try {
    process.kill(info.pid);
    clearServiceInfo();
    logger.success(`Service stopped (PID ${info.pid})`);
    return { success: true, message: 'Service stopped', data: { pid: info.pid } };
  } catch (e: any) {
    logger.error(`Failed to stop service: ${e.message}`);
    return { success: false, message: `Failed to stop service: ${e.message}` };
  }
}

export function serviceStatusCommand(): CommandResult {
  const info = readServiceInfo();
  if (!info) {
    logger.info('Service not running');
    return { success: true, message: 'Service not running', data: { running: false } };
  }

  const alive = isProcessAlive(info.pid);
  if (alive) {
    logger.success(`Service running (PID ${info.pid}, port ${info.port}, started ${info.startedAt})`);
    return { success: true, message: 'Service running', data: { running: true, pid: info.pid, port: info.port } };
  }

  clearServiceInfo();
  logger.info('Service not running (stale PID file cleared)');
  return { success: true, message: 'Service not running', data: { running: false } };
}

export function serviceSetDisabledCommand(disabled: boolean): CommandResult {
  // Persist the disabled flag in the layered config home dir.
  const disabledFile = path.join(getCodeThonHome(), 'service-disabled');
  writeFileAtomic(disabledFile, JSON.stringify({ disabled, updatedAt: new Date().toISOString() }));
  logger.success(`Service auto-start ${disabled ? 'disabled' : 'enabled'}`);
  return { success: true, message: `Service auto-start ${disabled ? 'disabled' : 'enabled'}` };
}

export function isServiceDisabled(): boolean {
  try {
    const data = readJSON<{ disabled: boolean }>(path.join(getCodeThonHome(), 'service-disabled'));
    return data?.disabled === true;
  } catch {
    return false;
  }
}

/** Dispatcher shared by the CLI registration and the REPL. */
export async function serviceCommand(words: string[], opts: ServiceCommandOptions = {}): Promise<CommandResult> {
  const [sub, ...rest] = words;
  if (!sub || sub === 'status') return serviceStatusCommand();
  if (sub === 'start') return serviceStartCommand(opts);
  if (sub === 'stop') return serviceStopCommand();
  if (sub === 'set') {
    const [key, value] = rest;
    if (key === 'disabled') {
      if (value === 'true') return serviceSetDisabledCommand(true);
      if (value === 'false') return serviceSetDisabledCommand(false);
      logger.warn('Usage: ct service set disabled <true|false>');
      return { success: false, message: 'Usage: ct service set disabled <true|false>' };
    }
    logger.warn(`Unknown service set key: ${key}`);
    return { success: false, message: `Unknown service set key: ${key}` };
  }
  logger.warn(`Unknown service subcommand: ${sub}. Usage: ct service [start|stop|status|set disabled <true|false>]`);
  return { success: false, message: `Unknown service subcommand: ${sub}` };
}

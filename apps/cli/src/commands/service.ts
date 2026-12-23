import fs from 'fs';
import path from 'path';
import { spawn } from 'child_process';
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

function findServerBinary(): string {
  const candidates = [
    path.join(__dirname, '..', '..', 'dist', 'index.js'),
    path.join(__dirname, '..', 'dist', 'index.js'),
  ];
  for (const c of candidates) {
    try {
      if (fs.existsSync(c)) return c;
    } catch {
      /* ignore */
    }
  }
  // Fall back: try to find any dist entry point
  const distDir = path.join(__dirname, '..', '..', 'dist');
  if (fs.existsSync(distDir)) {
    const entries = fs.readdirSync(distDir);
    const indexEntry = entries.find((e) => e.startsWith('index') && e.endsWith('.js'));
    if (indexEntry) return path.join(distDir, indexEntry);
  }
  // Last resort: return the expected path, caller will handle the error
  return path.join(__dirname, '..', '..', 'dist', 'index.js');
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
  const child = spawn(process.execPath, [serverPath, 'serve'], {
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: process.cwd(),
    env: { ...process.env, CODETHON_SERVICE: '1' },
  });

  child.unref();

  // Read the port the server writes to stdout.
  let portResolve: (p: number) => void;
  const portPromise = new Promise<number>((resolve) => {
    portResolve = resolve;
  });

  let portStr = '';
  child.stdout?.on('data', (data) => {
    portStr += data.toString();
    const match = portStr.match(/PORT:(\d+)/);
    if (match) {
      portResolve(parseInt(match[1], 10));
    }
  });

  const timeout = setTimeout(() => {
    portResolve(-1);
  }, 5000);

  const port = await portPromise;
  clearTimeout(timeout);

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

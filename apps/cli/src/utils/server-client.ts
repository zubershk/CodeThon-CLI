import { logger } from '../utils';
import { serviceStartCommand, serviceStatusCommand, isServiceDisabled } from '../commands/service';

/** Shared server URL for the client-server connection. */
export const DEFAULT_SERVER_URL = 'http://127.0.0.1:4096';

export function getServerUrl(): string {
  return process.env.CODETHON_SERVER_URL ?? DEFAULT_SERVER_URL;
}

/** Ensure the background server is running, starting it if needed. Returns true when ready. */
export async function ensureServerRunning(): Promise<boolean> {
  const status = serviceStatusCommand();
  if (status.success && (status.data as { running?: boolean })?.running) {
    return true;
  }
  if (isServiceDisabled()) {
    logger.warn('Service auto-start is disabled. Run "ct service start" manually.');
    return false;
  }
  // Don't auto-start in test environments.
  if (process.env.NODE_ENV === 'test' || process.env.CODETHON_TEST === '1') {
    return false;
  }
  const result = await serviceStartCommand();
  if (!result.success) {
    logger.error('Failed to start the server. Run "ct service start" manually.');
    return false;
  }
  // Wait briefly for the server to be ready.
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 200));
    const s = serviceStatusCommand();
    if (s.success && (s.data as { running?: boolean })?.running) {
      return true;
    }
  }
  logger.error('Server did not become ready in time. Run "ct service start" manually.');
  return false;
}

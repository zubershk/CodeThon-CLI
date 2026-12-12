import os from 'os';
import path from 'path';

/**
 * Root directory for all CodeThon user state (config, projects, sessions,
 * credentials, onboarding). Defaults to `~/.codethon`; `CODETHON_HOME`
 * overrides it (used by the test suite for hermetic runs and by SDK hosts
 * embedding the CLI). Resolved on every call so hosts/tests can set the
 * env var before first use.
 */
export function getCodeThonHome(): string {
  const override = process.env.CODETHON_HOME?.trim();
  return override ? path.resolve(override) : path.join(os.homedir(), '.codethon');
}

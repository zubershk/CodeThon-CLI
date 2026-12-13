import { spawnSync } from 'child_process';

// Child processes get a fresh ALLOWLIST environment, never the parent env
// minus a denylist: suffix/prefixed secrets (GITHUB_TOKEN,
// CODETHON_OPENAI_KEY, ...) and loader-injection vars (NODE_OPTIONS,
// LD_PRELOAD, PYTHONPATH) cannot leak by construction. Names are matched
// case-insensitively (Windows env keys vary in casing).
const ALLOWED_VARS = new Set([
  'PATH',
  'HOME',
  'USER',
  'USERNAME',
  'HOSTNAME',
  'COMPUTERNAME',
  'TEMP',
  'TMP',
  'TMPDIR',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'PROCESSOR_ARCHITECTURE',
  'PROCESSOR_IDENTIFIER',
  'PROCESSOR_LEVEL',
  'PROCESSOR_REVISION',
  'NUMBER_OF_PROCESSORS',
  'OS',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  'COMMONPROGRAMFILES(X86)',
  'NODE_ENV',
  'CI',
  'SHELL',
  'TERM',
  'COLORTERM',
  'LANG',
  'TZ',
  'PWD',
  'OLDPWD',
]);

const ALLOWED_PREFIXES = ['LC_', 'NPM_PACKAGE_', 'NPM_LIFECYCLE_'];

// Defence in depth if the allowlist ever grows: credential-shaped names and
// loader/execution-injection hooks are denied even when otherwise allowed.
const DENIED_NAME_RE =
  /(^|_)(TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE[_-]?KEY|ACCESS[_-]?KEY|CREDENTIALS?|DATABASE_URL|DB_URL|CONNECTION_STRING)(_|$)/i;
const DENIED_EXACT_OR_PREFIX = [
  'NODE_OPTIONS',
  'NODE_PATH',
  'LD_',
  'DYLD_',
  'PYTHON',
  'PERL5OPT',
  'RUBYOPT',
  'GIT_SSH_COMMAND',
  'GIT_EXTERNAL_DIFF',
  'GIT_PAGER',
  'SSH_ASKPASS',
  'SUDO_ASKPASS',
];

function isDeniedEnvKey(upperKey: string): boolean {
  if (DENIED_NAME_RE.test(upperKey)) return true;
  return DENIED_EXACT_OR_PREFIX.some((prefix) =>
    prefix.endsWith('_') ? upperKey.startsWith(prefix) : upperKey === prefix || upperKey.startsWith(`${prefix}_`),
  );
}

export function sanitizeEnv(): NodeJS.ProcessEnv {
  const safe: NodeJS.ProcessEnv = {};
  for (const key of Object.keys(process.env)) {
    const upper = key.toUpperCase();
    if (isDeniedEnvKey(upper)) continue;
    if (ALLOWED_VARS.has(upper) || ALLOWED_PREFIXES.some((prefix) => upper.startsWith(prefix))) {
      safe[key] = process.env[key];
    }
  }
  return safe;
}

const WIN_CMD_WRAPPERS = new Set([
  'npm',
  'npx',
  'pnpm',
  'yarn',
  'next',
  'tsc',
  'eslint',
  'prettier',
  'gh',
  'code',
  'docker',
  'docker-compose',
  'python',
  'pip',
  'nslookup',
  'ping',
  'tracert',
  'ipconfig',
  'systeminfo',
]);

export function resolveBin(bin: string): string {
  if (process.platform === 'win32' && WIN_CMD_WRAPPERS.has(bin)) {
    return `${bin}.cmd`;
  }
  return bin;
}

export function spawnCommand(
  command: string,
  options: {
    cwd?: string;
    timeout?: number;
    encoding?: BufferEncoding;
    maxBuffer?: number;
  } = {},
): { stdout: string; stderr: string; status: number | null; error?: Error } {
  const parts = command.split(/\s+/);
  const bin = resolveBin(parts[0]);
  const args = parts.slice(1);

  const needsShell = process.platform === 'win32' && (WIN_CMD_WRAPPERS.has(parts[0]) || bin.endsWith('.cmd'));
  try {
    const result = spawnSync(bin, args, {
      cwd: options.cwd ?? process.cwd(),
      timeout: options.timeout ?? 30000,
      encoding: options.encoding ?? 'utf-8',
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
      shell: needsShell,
      env: sanitizeEnv(),
    });

    return {
      stdout: (result.stdout ?? '') as string,
      stderr: (result.stderr ?? '') as string,
      status: result.status,
      error: result.error ?? undefined,
    };
  } catch (e: any) {
    return { stdout: '', stderr: e.message, status: e.status ?? 1, error: e };
  }
}

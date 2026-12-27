import { tmpdir } from 'os';

/**
 * OS-level command sandboxing (pillar 4): restricts network access and
 * confines file writes to the project root for `run_command` spawns.
 *
 * - macOS: Seatbelt via `/usr/bin/sandbox-exec -p <profile>` (deny network,
 *   allow writes only under the project root).
 * - Linux: bubblewrap (`bwrap --unshare-net`, `/` read-only, project root
 *   bind-mounted rw, private tmpfs on /tmp).
 * - Windows: no supported sandbox — mode resolves to 'off'.
 *
 * Off by default: opt in with `CODETHON_SANDBOX=seatbelt` (macOS) or
 * `CODETHON_SANDBOX=bwrap` (Linux). `CODETHON_SANDBOX=off` always disables.
 * The sandbox is best-effort hardening, not a security boundary against a
 * determined adversary — the allowlist (approval-rules) remains the primary
 * command gate.
 */

export type SandboxMode = 'seatbelt' | 'bwrap' | 'off' | 'unsupported';

export interface SandboxInvocation {
  bin: string;
  args: string[];
  shell: boolean;
  profile: string;
}

/** Resolve the effective sandbox mode from env + platform (never throws). */
export function resolveSandboxMode(env: Record<string, string | undefined>, platform: NodeJS.Platform): SandboxMode {
  const raw = (env.CODETHON_SANDBOX ?? '').trim().toLowerCase();
  if (!raw || raw === 'off' || raw === '0' || raw === 'false') return 'off';
  // Only the exact platform value enables a sandbox; unknown/cross-platform
  // values stay off instead of silently enabling the wrong confinement.
  if (platform === 'darwin') return raw === 'seatbelt' ? 'seatbelt' : 'off';
  if (platform === 'linux') return raw === 'bwrap' ? 'bwrap' : 'off';
  return 'unsupported'; // win32: no OS sandbox honored
}

function seatbeltProfile(cwd: string): string {
  // Deny network; allow writes only under the project root. Everything else
  // (reads, exec, fork) stays allowed so package managers and compilers work.
  return [
    '(version 1)',
    '(deny network*)',
    // Deny writes everywhere except the project root and the OS temp dir;
    // without this deny the allow rules below would not confine anything
    // (Seatbelt allows by default when no deny matches).
    '(deny file-write*)',
    `(allow file-write* (subpath ${JSON.stringify(cwd)}))`,
    `(allow file-write* (subpath ${JSON.stringify(tmpdir())}))`,
  ].join('\n');
}

/**
 * Wrap a command invocation for the given sandbox mode. Returns the original
 * invocation untouched when mode is 'off'/'unsupported'.
 */
export function buildSandboxInvocation(
  mode: SandboxMode,
  cmd: string,
  args: string[],
  cwd: string,
): { bin: string; args: string[]; shell: boolean; profile: string } {
  if (mode === 'seatbelt') {
    const profile = seatbeltProfile(cwd);
    return { bin: '/usr/bin/sandbox-exec', args: ['-p', profile, '--', cmd, ...args], shell: false, profile };
  }
  if (mode === 'bwrap') {
    const bwrapArgs = [
      '--unshare-net',
      '--dev',
      '/dev',
      '--proc',
      '/proc',
      '--ro-bind',
      '/',
      '/',
      '--bind',
      cwd,
      cwd,
      '--chdir',
      cwd,
      '--tmpfs',
      '/tmp',
      '--',
      cmd,
      ...args,
    ];
    return { bin: 'bwrap', args: bwrapArgs, shell: false, profile: 'bwrap' };
  }
  return { bin: cmd, args, shell: false, profile: 'none' };
}

/** Convenience for spawn sites: apply the sandbox when active, else pass through. */
export function applySandbox(
  mode: SandboxMode,
  cmd: string,
  args: string[],
  cwd: string,
): { bin: string; args: string[]; shell: boolean } {
  if (mode !== 'seatbelt' && mode !== 'bwrap') return { bin: cmd, args, shell: false };
  const inv = buildSandboxInvocation(mode, cmd, args, cwd);
  return { bin: inv.bin, args: inv.args, shell: inv.shell };
}

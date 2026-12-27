import { describe, expect, it } from 'vitest';
import { applySandbox, buildSandboxInvocation, resolveSandboxMode } from '../src/utils/sandbox';

describe('resolveSandboxMode', () => {
  it('is off unless explicitly enabled', () => {
    expect(resolveSandboxMode({}, 'darwin')).toBe('off');
    expect(resolveSandboxMode({ CODETHON_SANDBOX: '' }, 'linux')).toBe('off');
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'off' }, 'darwin')).toBe('off');
    expect(resolveSandboxMode({ CODETHON_SANDBOX: '0' }, 'linux')).toBe('off');
  });

  it('maps the env value per platform', () => {
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'seatbelt' }, 'darwin')).toBe('seatbelt');
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'bwrap' }, 'linux')).toBe('bwrap');
    // Cross-platform values are ignored rather than misapplied.
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'bwrap' }, 'darwin')).toBe('off');
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'seatbelt' }, 'linux')).toBe('off');
    // Windows has no honored sandbox.
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'seatbelt' }, 'win32')).toBe('unsupported');
    // Unknown values never enable a sandbox.
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'garbage' }, 'darwin')).toBe('off');
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'garbage' }, 'linux')).toBe('off');
  });

  it('case-insensitive', () => {
    expect(resolveSandboxMode({ CODETHON_SANDBOX: 'Seatbelt' }, 'darwin')).toBe('seatbelt');
  });
});

describe('buildSandboxInvocation', () => {
  const cwd = '/repo/proj';

  it('seatbelt: sandbox-exec with a profile denying network and scoping writes', () => {
    const inv = buildSandboxInvocation('seatbelt', 'npm', ['run', 'build'], cwd);
    expect(inv.bin).toBe('/usr/bin/sandbox-exec');
    expect(inv.shell).toBe(false);
    expect(inv.args[0]).toBe('-p');
    const profile = inv.args[1] as string;
    expect(profile).toContain('(deny network*)');
    expect(profile).toContain('(deny file-write*)');
    expect(profile).toContain('(subpath "/repo/proj")');
    expect(inv.args.slice(-4)).toEqual(['--', 'npm', 'run', 'build']);
  });

  it('bwrap: unshare-net, ro-bind /, rw bind of cwd, private /tmp', () => {
    const inv = buildSandboxInvocation('bwrap', 'npm', ['test'], cwd);
    expect(inv.bin).toBe('bwrap');
    expect(inv.args).toContain('--unshare-net');
    expect(inv.args).toContain('--ro-bind');
    expect(inv.args).toContain('/');
    const bindIdx = inv.args.indexOf('--bind');
    expect(inv.args[bindIdx + 1]).toBe(cwd);
    expect(inv.args[bindIdx + 2]).toBe(cwd);
    expect(inv.args).toContain('--tmpfs');
    expect(inv.args[inv.args.indexOf('--') + 1]).toBe('npm');
  });

  it('off/unsupported: passthrough unchanged', () => {
    for (const mode of ['off', 'unsupported'] as const) {
      const inv = buildSandboxInvocation(mode, 'git', ['status'], cwd);
      expect(inv.bin).toBe('git');
      expect(inv.args).toEqual(['status']);
    }
  });
});

describe('applySandbox', () => {
  it('passes through for off and wraps for seatbelt', () => {
    expect(applySandbox('off', 'node', ['-v'], '/r')).toEqual({ bin: 'node', args: ['-v'], shell: false });
    const seat = applySandbox('seatbelt', 'node', ['-v'], '/r');
    expect(seat.bin).toBe('/usr/bin/sandbox-exec');
    // -v is the last arg in the seatbelt-invoked command
    expect(seat.args[seat.args.length - 1]).toBe('-v');
  });
});

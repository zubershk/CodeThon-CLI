import path from 'path';
import { pathToFileURL } from 'url';
import { describe, expect, it } from 'vitest';

/**
 * Pure helpers of scripts/build-sea-binary.mjs (#183): the SEA release
 * build script itself is exercised end-to-end by the release matrix
 * (and locally by running it), but the naming/arg/checksum contracts
 * are unit-tested here so artifact names stay stable for the
 * checksums job and for #185's install scripts.
 */

// Dynamic import with a computed specifier: keeps tsc from trying to
// type-resolve the .mjs build script (it has no declarations).
const scriptUrl = pathToFileURL(path.join(__dirname, '../../../scripts/build-sea-binary.mjs')).href;
const script: any = await import(scriptUrl);

describe('SEA build script helpers (#183)', () => {
  it('platformLabel maps Node platforms to release labels', () => {
    expect(script.platformLabel('win32')).toBe('windows');
    expect(script.platformLabel('linux')).toBe('linux');
    expect(script.platformLabel('darwin')).toBe('darwin');
  });

  it('platformLabel rejects unknown platforms', () => {
    expect(() => script.platformLabel('freebsd')).toThrow(/unsupported/i);
  });

  it('artifactName follows ct-<os>-<arch>[.exe]', () => {
    expect(script.artifactName('win32', 'x64')).toBe('ct-windows-x64.exe');
    expect(script.artifactName('linux', 'x64')).toBe('ct-linux-x64');
    expect(script.artifactName('darwin', 'arm64')).toBe('ct-darwin-arm64');
    expect(script.artifactName('darwin', 'x64')).toBe('ct-darwin-x64');
  });

  it('checksumLine uses the sha256sum two-space format', () => {
    expect(script.checksumLine('abc123', 'ct-linux-x64')).toBe('abc123  ct-linux-x64\n');
  });

  it('parseArgs defaults to no explicit out dir', () => {
    expect(script.parseArgs([])).toEqual({ outDir: null, help: false });
  });

  it('parseArgs accepts --out <dir> and --out=<dir>', () => {
    expect(script.parseArgs(['--out', 'dist-sea'])).toEqual({ outDir: 'dist-sea', help: false });
    expect(script.parseArgs(['--out=elsewhere'])).toEqual({ outDir: 'elsewhere', help: false });
  });

  it('parseArgs recognises --help', () => {
    expect(script.parseArgs(['--help'])).toEqual({ outDir: null, help: true });
  });

  it('parseArgs rejects unknown flags and a missing --out value', () => {
    expect(() => script.parseArgs(['--bogus'])).toThrow(/unknown/i);
    expect(() => script.parseArgs(['--out'])).toThrow(/--out/);
  });
});

describe('SEA signing helpers (#192)', () => {
  const plist = '/repo/scripts/sea-entitlements.plist';
  const exe = '/out/ct-darwin-arm64';

  it('macCodesignArgs ad-hoc: runtime + entitlements, no timestamp', () => {
    const args = script.macCodesignArgs({ identity: '-', entitlementsPath: plist, exe });
    expect(args).toEqual(['--force', '--options', 'runtime', '--entitlements', plist, '--sign', '-', exe]);
  });

  it('macCodesignArgs Developer ID: adds RFC3161 timestamp', () => {
    const identity = 'Developer ID Application: Example Dev (TEAMID1234)';
    const args = script.macCodesignArgs({ identity, entitlementsPath: plist, exe });
    expect(args).toContain('--timestamp');
    expect(args).toContain(identity);
    expect(args[args.length - 1]).toBe(exe);
  });

  it('resolveMacIdentity defaults to ad-hoc without env', () => {
    expect(script.resolveMacIdentity({})).toBe('-');
    expect(script.resolveMacIdentity({ MACOS_SIGN_IDENTITY: 'Developer ID Application: X (Y)' })).toBe(
      'Developer ID Application: X (Y)',
    );
    expect(script.resolveMacIdentity({ MACOS_SIGN_IDENTITY: '  ' })).toBe('-');
  });

  it('shouldNotarize requires the full ASC key set', () => {
    expect(script.shouldNotarize({})).toBe(false);
    expect(script.shouldNotarize({ MACOS_ASC_KEY_ID: 'K' })).toBe(false);
    expect(script.shouldNotarize({ MACOS_ASC_KEY_ID: 'K', MACOS_ASC_ISSUER_ID: 'I' })).toBe(false);
    expect(
      script.shouldNotarize({ MACOS_ASC_KEY_ID: 'K', MACOS_ASC_ISSUER_ID: 'I', MACOS_ASC_KEY_PATH: '/tmp/k.p8' }),
    ).toBe(true);
  });

  it('windowsPfxPath reflects WINDOWS_PFX_PATH presence', () => {
    expect(script.windowsPfxPath({})).toBeNull();
    expect(script.windowsPfxPath({ WINDOWS_PFX_PATH: 'C:\\tmp\\sign.pfx' })).toBe('C:\\tmp\\sign.pfx');
  });

  it('windowsSigntoolArgs uses SHA256 + RFC3161 timestamp', () => {
    const args = script.windowsSigntoolArgs({ pfxPath: 'C:\\tmp\\sign.pfx', password: 'pw', exe: 'C:\\out\\ct.exe' });
    expect(args).toEqual([
      'sign',
      '/fd',
      'SHA256',
      '/tr',
      'http://timestamp.digicert.com',
      '/td',
      'SHA256',
      '/f',
      'C:\\tmp\\sign.pfx',
      '/p',
      'pw',
      'C:\\out\\ct.exe',
    ]);
  });

  it('windowsSigntoolArgs omits /p for passwordless certificates', () => {
    const args = script.windowsSigntoolArgs({ pfxPath: 'C:\\tmp\\sign.pfx', password: '', exe: 'C:\\out\\ct.exe' });
    expect(args).not.toContain('/p');
    expect(args[args.length - 1]).toBe('C:\\out\\ct.exe');
  });
});

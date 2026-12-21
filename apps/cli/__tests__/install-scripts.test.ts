import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Standalone-binary installers (#185, ADR 0003/0005): scripts/install.sh
 * (POSIX) and scripts/install.ps1 (Windows) download the SEA binary +
 * SHA256SUMS from GitHub Releases, verify the checksum, and put ct on
 * PATH. These tests pin the asset-name contract with the SEA builder
 * (scripts/build-sea-binary.mjs) so a rename on either side fails here
 * instead of in a user's terminal. Full download/install behavior is
 * exercised manually; the checksum-download path needs a real release.
 */

const root = path.join(__dirname, '../../..');
const shPath = path.join(root, 'scripts', 'install.sh');
const ps1Path = path.join(root, 'scripts', 'install.ps1');
const readmePath = path.join(root, 'README.md');

const builderUrl = pathToFileURL(path.join(root, 'scripts', 'build-sea-binary.mjs')).href;
const builder: any = await import(builderUrl);

const shProbe = spawnSync('sh', ['-c', 'true'], { encoding: 'utf-8' });
const hasSh = !shProbe.error;
const itIfSh = hasSh ? it : it.skip;

const WIN_ASSETS = ['ct-windows-x64.exe', 'ct-windows-arm64.exe'];
const POSIX_ASSETS = [
  builder.artifactName('linux', 'x64'),
  builder.artifactName('linux', 'arm64'),
  builder.artifactName('darwin', 'x64'),
  builder.artifactName('darwin', 'arm64'),
];

describe('install scripts (#185)', () => {
  it('POSIX installer names every SEA artifact the builder can produce', () => {
    const sh = fs.readFileSync(shPath, 'utf-8');
    for (const asset of POSIX_ASSETS) expect(sh).toContain(asset);
  });

  it('PowerShell installer names the Windows SEA artifacts', () => {
    const ps1 = fs.readFileSync(ps1Path, 'utf-8');
    for (const asset of WIN_ASSETS) expect(ps1).toContain(asset);
    expect(builder.artifactName('win32', 'x64')).toBe(WIN_ASSETS[0]);
    expect(builder.artifactName('win32', 'arm64')).toBe(WIN_ASSETS[1]);
  });

  it('both installers verify SHA256SUMS before installing', () => {
    const sh = fs.readFileSync(shPath, 'utf-8');
    const ps1 = fs.readFileSync(ps1Path, 'utf-8');
    expect(sh).toContain('SHA256SUMS');
    expect(ps1).toContain('SHA256SUMS');
    expect(ps1).toContain('Get-FileHash');
  });

  it('README documents both install channels', () => {
    const readme = fs.readFileSync(readmePath, 'utf-8');
    expect(readme).toContain('install.sh');
    expect(readme).toContain('install.ps1');
    expect(readme).toMatch(/standalone binary/i);
  });

  itIfSh('install.sh asset_name maps uname os/arch to artifact names', () => {
    const cases: Array<[string, string, string]> = [
      ['Darwin', 'arm64', 'ct-darwin-arm64'],
      ['Darwin', 'x86_64', 'ct-darwin-x64'],
      ['Linux', 'x86_64', 'ct-linux-x64'],
      ['Linux', 'aarch64', 'ct-linux-arm64'],
    ];
    for (const [os, arch, expected] of cases) {
      const r = spawnSync('sh', ['-c', `. "${shPath}"; asset_name "${os}" "${arch}"`], { encoding: 'utf-8' });
      expect(r.status, `${os}/${arch}`).toBe(0);
      expect(String(r.stdout).trim()).toBe(expected);
    }
  });

  itIfSh('install.sh asset_name rejects unsupported platforms', () => {
    const r = spawnSync('sh', ['-c', `. "${shPath}"; asset_name FreeBSD amd64`], { encoding: 'utf-8' });
    expect(r.status).not.toBe(0);
  });

  itIfSh('install.sh passes sh -n syntax check', () => {
    const r = spawnSync('sh', ['-n', shPath], { encoding: 'utf-8' });
    expect(r.status).toBe(0);
  });

  it.skipIf(process.platform !== 'win32')(
    'install.ps1 parses as PowerShell',
    () => {
      const script = `$errors = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${ps1Path.replace(/'/g, "''")}', [ref]$null, [ref]$errors); if ($errors -and $errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 }`;
      // Spawning PowerShell regularly exceeds the 5s default on loaded
      // Windows runners (#305); the spawn timeout gives a clear error
      // instead of hanging the worker.
      const r = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf-8', timeout: 45_000 });
      expect(r.status).toBe(0);
    },
    60_000,
  );
});

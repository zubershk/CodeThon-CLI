import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { describe, expect, it } from 'vitest';

// TEMPORARY diagnostic for CI-only DPAPI failure — to be removed.
describe('dpapi diagnostic', () => {
  it('replicates store/load and logs results', () => {
    if (process.platform !== 'win32') return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dpapi-diag-'));
    const secretPath = path.join(dir, 'secrets', 'OPENAI_API_KEY.txt');
    fs.mkdirSync(path.dirname(secretPath), { recursive: true });
    const safePath = secretPath.replace(/'/g, "''");
    const value = 'sk-diag-1234567890';

    const storeScript = `
$secret = [Console]::In.ReadToEnd().Trim()
Write-Host "STDIN_LEN=$($secret.Length)"
$secure = ConvertTo-SecureString $secret -AsPlainText -Force
$encrypted = ConvertFrom-SecureString $secure
Set-Content -LiteralPath '${safePath}' -Value $encrypted
`;
    const store = spawnSync('powershell', ['-NoProfile', '-Command', storeScript], {
      timeout: 15000, encoding: 'utf-8', windowsHide: true, input: value,
    });
    console.log('STORE status=', store.status, 'stdout=', JSON.stringify(store.stdout), 'stderr=', JSON.stringify(store.stderr), 'error=', store.error?.message);
    console.log('FILE exists=', fs.existsSync(secretPath), 'size=', fs.existsSync(secretPath) ? fs.statSync(secretPath).size : 0);

    const loadScript = `
if (-not (Test-Path -LiteralPath '${safePath}')) { exit 2 }
$encrypted = (Get-Content -LiteralPath '${safePath}' -Raw).Trim()
Write-Host "BLOB_LEN=$($encrypted.Length)"
$secure = ConvertTo-SecureString $encrypted
$bstr = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
[System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
`;
    const load = spawnSync('powershell', ['-NoProfile', '-Command', loadScript], {
      timeout: 15000, encoding: 'utf-8', windowsHide: true,
    });
    console.log('LOAD status=', load.status, 'stdout=', JSON.stringify(load.stdout), 'stderr=', JSON.stringify(String(load.stderr).slice(0, 500)), 'error=', load.error?.message);
    fs.rmSync(dir, { recursive: true, force: true });
    expect(true).toBe(true);
  });
});

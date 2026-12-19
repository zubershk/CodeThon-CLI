# CodeThon CLI standalone-binary installer (#185, ADR 0003/0005).
# Detects architecture, downloads the SEA binary + SHA256SUMS from
# GitHub Releases, verifies the checksum, and puts ct on your PATH.
# No Node.js required.
#Requires -Version 5.1
param(
  [string]$Version = "latest"
)

$ErrorActionPreference = "Stop"
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}

function Get-AssetName {
  param([string]$Arch)
  switch ($Arch) {
    "AMD64" { return "ct-windows-x64.exe" }
    "ARM64" { return "ct-windows-arm64.exe" }
    default { throw "Unsupported Windows architecture: $Arch" }
  }
}

function Fail-WithFallback {
  param([string]$Message)
  Write-Host "error: $Message" -ForegroundColor Red
  Write-Host "Fallback: npm install -g codethon-cli (requires Node.js 22+)"
  exit 1
}

$repo = "zubershk/CodeThon-CLI"
$arch = $env:PROCESSOR_ARCHITECTURE
if (-not $arch) {
  $arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString()
}
$asset = Get-AssetName $arch

if ($Version -eq "latest") {
  $base = "https://github.com/$repo/releases/latest/download"
} elseif ($Version.StartsWith("v")) {
  $base = "https://github.com/$repo/releases/download/$Version"
} else {
  $base = "https://github.com/$repo/releases/download/v$Version"
}

$tmp = Join-Path $env:TEMP ("codethon-install-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tmp | Out-Null
try {
  $exePath = Join-Path $tmp $asset
  try {
    Invoke-WebRequest -Uri "$base/$asset" -OutFile $exePath -UseBasicParsing
    Invoke-WebRequest -Uri "$base/SHA256SUMS" -OutFile (Join-Path $tmp "SHA256SUMS") -UseBasicParsing
  } catch {
    Fail-WithFallback "download failed for $asset from $base. Standalone binaries attach to signed releases (ADR 0005); if none exist yet, use npm. Detail: $($_.Exception.Message)"
  }

  $expected = $null
  foreach ($line in (Get-Content (Join-Path $tmp "SHA256SUMS"))) {
    $parts = $line.Trim() -split '\s+'
    if ($parts.Count -ge 2 -and $parts[1] -eq $asset) { $expected = $parts[0]; break }
  }
  if (-not $expected) {
    Fail-WithFallback "no checksum for $asset in SHA256SUMS; refusing to install"
  }
  $actual = (Get-FileHash -Path $exePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actual -ne $expected.ToLowerInvariant()) {
    Fail-WithFallback "checksum mismatch for $asset (expected $expected, got $actual); refusing to install"
  }

  $installDir = if ($env:CODETHON_INSTALL_DIR) { $env:CODETHON_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "Programs\codethon\bin" }
  New-Item -ItemType Directory -Force -Path $installDir | Out-Null
  $dest = Join-Path $installDir "ct.exe"
  Copy-Item -Path $exePath -Destination $dest -Force

  $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
  $entries = @()
  if ($userPath) { $entries = $userPath -split ';' }
  if ($entries -notcontains $installDir) {
    $newPath = if ($userPath) { "$userPath;$installDir" } else { $installDir }
    [Environment]::SetEnvironmentVariable("Path", $newPath, "User")
    $env:Path = "$env:Path;$installDir"
    Write-Host "Added $installDir to your User PATH (restart your terminal to pick it up)."
  }

  $ver = & $dest --version
  Write-Host "Installed ct $ver to $dest"
} finally {
  Remove-Item -Path $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

# demo-live.ps1 - opens the linked CodeThon CLI in a new interactive window.
# Nothing is published: this runs the local checkout via the global `ct` link.
$repo = $PSScriptRoot

if (-not (Get-Command ct -ErrorAction SilentlyContinue)) {
  Write-Warning "ct is not on PATH - run: cd '$repo\apps\cli'; npm link"
  exit 1
}

# A fresh PowerShell window keeps the REPL interactive (a real TTY).
Start-Process -FilePath 'powershell.exe' `
  -ArgumentList '-NoExit', '-NoProfile', '-Command', 'ct' `
  -WorkingDirectory $repo

Write-Host "Opened CodeThon CLI in a new window (repo: $repo)"
Write-Host "Inside: type / for the command palette, /help for the guide, Ctrl+D to exit."

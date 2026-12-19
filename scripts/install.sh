#!/bin/sh
# CodeThon CLI standalone-binary installer (#185, ADR 0003/0005).
# Detects OS/arch, downloads the SEA binary + SHA256SUMS from GitHub
# Releases, verifies the checksum, and installs `ct` on PATH.
# No Node.js required. Usage: install.sh [version]   (e.g. v1.2.0, default: latest)
set -eu

REPO="zubershk/CodeThon-CLI"

# Map uname values to the release artifact names produced by
# scripts/build-sea-binary.mjs (pinned by __tests__/install-scripts.test.ts).
asset_name() {
  case "$1/$2" in
    Darwin/arm64) printf '%s\n' "ct-darwin-arm64" ;;
    Darwin/x86_64|Darwin/amd64) printf '%s\n' "ct-darwin-x64" ;;
    Linux/x86_64|Linux/amd64) printf '%s\n' "ct-linux-x64" ;;
    Linux/arm64|Linux/aarch64) printf '%s\n' "ct-linux-arm64" ;;
    *) echo "unsupported platform: $1/$2" >&2; return 1 ;;
  esac
}

fail() {
  echo "error: $1" >&2
  echo "Fallback: npm install -g codethon-cli (requires Node.js 22+)" >&2
  exit 1
}

download() {
  if command -v curl >/dev/null 2>&1; then
    curl -fsSL "$1" -o "$2"
  elif command -v wget >/dev/null 2>&1; then
    wget -qO "$2" "$1"
  else
    echo "error: curl or wget is required" >&2
    return 1
  fi
}

main() {
  version=${1:-latest}
  case "$version" in
    latest) base="https://github.com/$REPO/releases/latest/download" ;;
    v*) base="https://github.com/$REPO/releases/download/$version" ;;
    *) base="https://github.com/$REPO/releases/download/v$version" ;;
  esac

  asset=$(asset_name "$(uname -s)" "$(uname -m)") || fail "unsupported platform: $(uname -s)/$(uname -m)"

  tmp=$(mktemp -d)
  trap 'rm -rf "$tmp"' EXIT INT TERM

  download "$base/$asset" "$tmp/$asset" ||
    fail "download failed for $asset from $base. Standalone binaries attach to signed releases (ADR 0005); if none exist yet, use npm."
  download "$base/SHA256SUMS" "$tmp/SHA256SUMS" ||
    fail "could not download SHA256SUMS from $base"

  expected=$(awk -v a="$asset" '$2 == a { print $1; exit }' "$tmp/SHA256SUMS")
  [ -n "$expected" ] || fail "no checksum for $asset in SHA256SUMS; refusing to install"
  if command -v sha256sum >/dev/null 2>&1; then
    actual=$(sha256sum "$tmp/$asset" | awk '{ print $1 }')
  else
    actual=$(shasum -a 256 "$tmp/$asset" | awk '{ print $1 }')
  fi
  [ "$actual" = "$expected" ] ||
    fail "checksum mismatch for $asset (expected $expected, got $actual); refusing to install"

  install_dir=${CODETHON_INSTALL_DIR:-$HOME/.local/bin}
  mkdir -p "$install_dir"
  cp "$tmp/$asset" "$install_dir/ct"
  chmod +x "$install_dir/ct"

  ver=$("$install_dir/ct" --version 2>/dev/null || echo unknown)
  echo "Installed ct $ver to $install_dir/ct"
  case ":$PATH:" in
    *":$install_dir:"*) ;;
    *) echo "note: $install_dir is not on your PATH. Add it with: export PATH=\"$install_dir:\$PATH\"" ;;
  esac
  echo "Done. Run: ct"
}

# Run main only when executed (not sourced). Handle both separators so
# backslash paths (e.g. Git Bash on Windows) still match.
self=${0##*/}
self=${self##*\\}
if [ "$self" = "install.sh" ]; then
  main "$@"
fi

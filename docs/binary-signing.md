# Binary signing runbook (#192, ADR 0005)

The SEA release pipeline ([`scripts/build-sea-binary.mjs`](../scripts/build-sea-binary.mjs), `release.yml` `sea-binary` job) signs **inside the build script**, before smoke + hashing, so `SHA256SUMS` always matches the shipped bytes. Signing is credential-gated: with no secrets configured the matrix builds exactly as before (ad-hoc on macOS, unsigned on Windows) and the `SEA_SIGNING_ENABLED` gate keeps binaries off GitHub Releases.

## Required secrets (add under Settings → Secrets and variables → Actions)

| Secret | Value |
|---|---|
| `WINDOWS_PFX_BASE64` | Base64 of the Authenticode `.pfx` (OV cert, exportable from token/cloud HSM) |
| `WINDOWS_PFX_PASSWORD` | PFX password (omit/empty for passwordless certs) |
| `MACOS_CERT_P12_BASE64` | Base64 of the Developer ID Application `.p12` |
| `MACOS_CERT_PASSWORD` | `.p12` password |
| `MACOS_SIGN_IDENTITY` | e.g. `Developer ID Application: Jane Doe (TEAMID1234)` |
| `MACOS_ASC_KEY_ID` | App Store Connect API key ID |
| `MACOS_ASC_ISSUER_ID` | ASC API issuer ID |
| `MACOS_ASC_KEY_BASE64` | Base64 of the `.p8` private key |

Repository variable: `SEA_SIGNING_ENABLED=true` — flip **only after** a manual `release.yml` dispatch logs `authenticode signed (Windows)`, `Developer ID signed (macOS)`, and `notarized + stapled (macOS)` with all smokes green. Until then tag releases attach the npm tarball only.

## Procurement (maintainer, one-time)

- **Apple:** enroll in the Apple Developer Program ($99/yr); in Certificates create a *Developer ID Application* certificate, export `.p12` from Keychain; in App Store Connect → Users and Access → Integrations create an API key with *Developer* role and download the `.p8` (single download — store it).
- **Windows:** buy an OV code-signing certificate (ADR 0005: SSL.com-class, ~$129/yr) issued onto hardware/cloud-HSM key storage, and export/provision a `.pfx`. Encode for the secret: `base64 -w0 sign.pfx` (Linux/macOS) — never commit the raw files.
- **Cloud-HSM caveat:** if the procured product is cloud-only signing (e.g. SSL.com eSigner, DigiCert KeyLocker) rather than an exportable PFX, the Windows step needs that vendor's signtool/cloud adapter instead of `windowsSigntoolArgs` — adjust `scripts/build-sea-binary.mjs` (the env-gate shape stays the same).

## Verification (after flipping)

The build script already runs `codesign --verify`, `stapler validate`, and `spctl --assess --type execute` (Gatekeeper) on macOS, and `signtool verify /pa` on Windows, before the smoke + hashing steps. The commands below remain for manual re-verification of downloaded artifacts:

```powershell
signtool verify /pa /v ct-windows-x64.exe   # Windows
```

```bash
codesign -dvv ct-darwin-arm64               # identity + hardened runtime flags
xcrun stapler validate ct-darwin-arm64      # notarization ticket stapled
spctl --assess --type execute ct-darwin-arm64
sha256sum -c SHA256SUMS                     # matches the signed bytes
```

## Matrix coverage

`sea-binary` builds on `windows-latest`, `ubuntu-latest`, `macos-latest`
(arm64), `windows-11-arm`, and `ubuntu-24.04-arm`, so every installer asset
except `ct-darwin-x64` (Intel Macs — no hosted Intel runner is used) is
produced. The checksums job derives its expected line count from the number
of `ct-*` assets instead of hardcoding it.

## Rollback

Set `SEA_SIGNING_ENABLED=false` (repo variable) — the next tag ships tarball-only again. Removing the secrets reverts the matrix to unsigned/ad-hoc builds.

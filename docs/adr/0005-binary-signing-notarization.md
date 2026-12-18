# ADR 0005: Binary signing + notarization decision

- Status: Accepted (decision recorded; credential procurement + CI signing implementation are follow-ups) — spike #184, amends ADR 0003 rollout
- Date: 2026-12-18
- Baseline: `main` @ `1cbc5b6` (#183 SEA matrix merged; dispatch run 50278372776 green on windows/ubuntu/macos)
- Tracking: epic #159 (gap 11); #170 spike → ADR 0003 → #183 matrix → this ADR → #185 install scripts

## Context

ADR 0003 adopted Node SEA binaries as an opt-in channel and set the rollout rule: **no binary is release-linked until this signing decision lands**. #183 built the matrix (unsigned/ad-hoc artifacts attach to a tag's GitHub Release — see the `SEA_SIGNING_ENABLED` gate landed with this ADR). Postject injection invalidates the Authenticode signature ("The signature seems corrupted!"), so shipped binaries currently start with zero reputation: SmartScreen blocks/warns on Windows, Gatekeeper kills or warns on macOS. This spike evaluates the options with current (Dec 2026) pricing and rules, and records the decision.

## Evidence

### Windows: the EV shortcut is gone

Microsoft's own guidance (Learn, "Code signing options", reviewed Nov 2026) now states EV certificates **no longer bypass SmartScreen** — that behavior was removed in 2024. OV, EV, and Azure Artifact Signing all build reputation the same way: a signed file shows a warning until its publisher/file hash accumulates clean downloads (typically weeks, hundreds of installs), after which reputation transfers across versions **only if the same publisher identity signs** (unsigned files restart at zero every release). Timestamping (RFC 3161) is required so signatures stay valid after certificate expiry.

| Option | Cost (Dec 2026 list) | SmartScreen | Notes |
|---|---|---|---|
| Azure Artifact Signing (ex-Trusted Signing) Basic | $9.99/mo ($119.88/yr), 5,000 sigs | builds over time | Microsoft-recommended; no token; CI-native. **Individuals: US/Canada only**; orgs US/CA/EU/UK+ |
| OV cert (SSL.com) | $129/yr (+ eSigner cloud HSM or $379 YubiKey) | builds over time | Cheapest CA list; hardware key storage mandatory since Jun 2023 |
| OV cert (DigiCert/Sectigo) | $696/yr own-token (DigiCert) / from $536.25/yr 5-yr plan (Sectigo) | builds over time | Worldwide availability |
| EV cert | $349/yr (SSL.com) – $972/yr (DigiCert) | **same as OV since 2024** | Premium buys nothing for SmartScreen; only driver submission / procurement checkboxes |
| No signature | $0 | strong block, resets per release | Current #183 state |

All publicly trusted code-signing certificates are now capped at 460-day validity (from 1 Mar 2026), and private keys must live in FIPS/Common-Criteria hardware (token or cloud HSM) — a downloadable PFX is not an option for OV either.

**Eligibility is the deciding constraint here:** Azure Artifact Signing's individual tier is limited to US/Canada, and this project's maintainer is India-based, so the cheapest recommended path is not available today regardless of price.

### macOS: Developer ID + hardened runtime + notarization

Outside the Mac App Store, Gatekeeper requires a Developer ID Application signature **and** a notarization ticket. The flow: sign with `--options runtime` (hardened runtime is mandatory for notarization), submit to Apple's notary service (`notarytool submit --wait`, ASC API key in CI), staple the ticket to the binary (`stapler staple`), verify (`stapler validate` / `spctl`).

Node SEA needs specific entitlements under the hardened runtime or V8 is killed at startup (JIT). Upstream Node's own `tools/osx-entitlements.plist` carries four: `allow-jit`, `disable-executable-page-protection`, `allow-dyld-environment-variables`, `disable-library-validation`. We adopt that exact set (`scripts/sea-entitlements.plist`, landed with this ADR; the build script now signs ad-hoc with `--options runtime` + this plist so the set is exercised in CI before any certificate exists).

Cost: Apple Developer Program, $99/yr. CI needs an App Store Connect API key (.p8 + issuer/key IDs) as secrets; notarization of a ~90 MB binary takes minutes per release.

### Linux

No signing ecosystem or Gatekeeper equivalent. Integrity is already covered by the per-artifact SHA256SUMS from #183 (verified in CI). A detached signature (e.g. minisign) remains possible later but is not required by any platform gate.

## Decision

**Sign both proprietary platforms; skip Linux (checksums suffice).**

1. **Windows — OV certificate via a cloud-HSM CA offering** (SSL.com OV + eSigner at time of writing, ~$129/yr + signing plan; Certum cloud is the alternate). Rationale: cheapest available to this maintainer, worldwide issuance, identical SmartScreen treatment to EV/Artifact Signing. **EV is rejected** (premium buys nothing since 2024). **Azure Artifact Signing is the recorded revisit trigger**: if individual eligibility expands beyond US/Canada, or an eligible org is formed, switch — it is cheaper and CI-native with no token.
2. **macOS — Apple Developer Program ($99/yr) + Developer ID Application**, hardened runtime with `scripts/sea-entitlements.plist`, notarization via `notarytool` (ASC API key) + stapling. Ad-hoc signing (current) is for CI/local only and is explicitly not distribution-grade.
3. **Linux — no signing**; SHA256SUMS remains the integrity mechanism.
4. **Release-linking gate:** binaries attach to a GitHub Release only when `SEA_SIGNING_ENABLED=true` (repo variable, landed with this ADR). Until credentials exist and CI signing is implemented, tag releases ship the npm tarball only — ADR 0003's rollout rule made mechanical.

## Alternatives considered

- **Stay unsigned (checksums only).** Rejected for Windows/macOS: SmartScreen's "Run anyway" friction on every release (reputation never compounds unsigned) and Gatekeeper kills on macOS make the binary channel worse than npm for first-run users — the exact friction ADR 0003 set out to remove. Acceptable for Linux.
- **EV certificate.** Rejected: $349–972/yr for zero SmartScreen advantage over OV since 2024 (Microsoft Learn). Revisit only for driver signing or enterprise procurement requirements, neither of which applies to a CLI.
- **Azure Artifact Signing now.** Rejected on eligibility, not merit: individual tier is US/Canada-only. Recorded as the preferred switch-to when eligibility changes (billing is $9.99/mo Basic; note billing starts at account creation and is not prorated, and free/trial Azure subscriptions are excluded).
- **Microsoft Store (MSIX re-signing).** Rejected: free and warning-free, but a CLI distributed via GitHub Releases + install script (#185) does not fit the Store model or its review cycle.
- **Self-signed certificates.** Rejected: treated like unsigned by SmartScreen; only useful inside managed enterprises.

## Consequences

Positive: a concrete, priced path exists for both gated platforms (~$230–350/yr combined at list prices: $99 Apple + ~$129–250 Windows OV/cloud-HSM); the entitlements set is proven in CI before money is spent; the release gate makes "no unsigned binaries linked" true by construction, not by release-day discipline.

Costs/risks (accepted): certificate procurement involves identity validation for a natural person (days); OV renewal/reissue roughly yearly (460-day cap) with reputation tied to consistent publisher identity — losing/changing the cert resets SmartScreen progress; notarization adds minutes and two Apple secrets to the release pipeline; ad-hoc/runtime signing changes must keep the macOS CI smoke green (the #183 matrix guards this).

## Rollout

This ADR → procure credentials (Apple Developer Program; Windows OV + cloud HSM) → implement CI signing behind `SEA_SIGNING_ENABLED` (Windows: `signtool` + RFC 3161 timestamp with the cloud-HSM-backed cert; macOS: Developer ID + runtime + entitlements, `notarytool submit --wait`, staple, validate) → flip the variable → #185 install scripts release-link signed binaries. Revisit Windows choice if Azure Artifact Signing individual eligibility expands.

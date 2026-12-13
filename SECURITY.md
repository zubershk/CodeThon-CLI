# Security Policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's
private vulnerability reporting for this repository
(**Security → Report a vulnerability**). Do not open a public issue for
security reports, and do not include real credentials, tokens, or other
users' data in any report.

When reporting, include:

- the CodeThon version (`ct --version`) and platform (OS, Node version);
- a description of the issue and its impact;
- steps to reproduce, ideally with a minimal, self-contained example
  using fake/test credentials only.

## Supported versions

Only the latest published release receives security fixes. Older versions
should be upgraded before reporting.

## Scope notes

CodeThon runs locally and executes model-directed tools (file writes,
commands, network fetches) under the user's privileges, gated by the
`--ask` approval flow, dry-run mode, an allowlisted-binary policy, and
secret redaction at rest. Reports in these areas are especially welcome:

- approval/policy bypasses (writes or commands executing without the
  configured gate);
- credential exposure (secrets written to disk, logs, journals, or child
  process environments);
- path traversal or sandbox escapes in file tools;
- injection through model/tool output into the terminal or transcripts.

There is currently no bug-bounty program; reports are handled on a
best-effort basis by the maintainer.

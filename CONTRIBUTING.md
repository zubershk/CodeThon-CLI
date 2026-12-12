# Contributing

CodeThon CLI should be easy to run from source, easy to package, and honest about what works from a global npm install.

## Local Setup

```bash
git clone https://github.com/zubershk/CodeThon-CLI
cd CodeThon-CLI
npm install
npm run build
node apps/cli/dist/index.js help
```

## Required Checks

Run these before opening a pull request:

```bash
npm run typecheck
npm test
npm run build
npm run smoke
```

## Issue-First Workflow

Every change starts as a GitHub issue and lands as one small, linked PR (see
`.github/pull_request_template.md`). The phased program is tracked in
[`docs/ROADMAP.md`](docs/ROADMAP.md) with findings in
[`docs/audit/2026-12-12-findings.md`](docs/audit/2026-12-12-findings.md).

1. Open an issue first (bug or feature-improvement template) stating the
   problem with evidence (`file:line`), the proposed solution, and acceptance
   criteria. No issue → no code change.
2. Branch from `main`: `<type>/<issue>-<slug>` (e.g. `fix/9-hermetic-config-home`).
3. One issue per PR. Keep PRs small and single-purpose; multiple PRs per
   phase are expected and preferred over one large PR.
4. The PR description must state Problem → Solution → Scope → Verification →
   Risks, and link the issue (`Fixes #<n>`).
5. Run the Required Checks below in the PR (docs-only PRs state the docs
   checks performed instead). Add or update tests when behaviour changes.
6. No direct pushes to `main`. Maintainers merge after review; update docs in
   the same PR as the behaviour they describe.

Agent-private guidance (`AGENTS.md`) is local-only and gitignored; never
commit it, `.env`, or built output.

## Package Check

The npm package should contain only the built CLI, README, and license.

```bash
cd apps/cli
npm pack --dry-run
```

## CLI Product Rules

- README examples must work from `npm install -g codethon-cli`.
- Prefer command aliases over breaking documented workflows.
- Keep Windows output scrollback-safe unless a terminal mode is proven stable.
- Do not silently switch providers or models when a user is setting up a project.
- Store secrets through `ct auth add`; do not ask npm users to edit repository files.
- AI-powered commands must fail fast with setup guidance when no provider is configured.

## Code Style

- Keep changes scoped.
- Prefer existing helpers in `src/utils`, `src/cil`, and `src/commands`.
- Add or update tests when behavior changes.
- Do not add new runtime dependencies unless the UX or safety gain is clear.

## Release Checklist

1. `npm run typecheck`
2. `npm test`
3. `npm run build`
4. `npm run smoke`
5. `cd apps/cli && npm pack --dry-run`
6. Test `node apps/cli/dist/index.js` in PowerShell and a Unix-like shell.

<!--
Every PR must link an issue and state the problem it solves and how.
One issue per PR. Keep PRs small and single-purpose.
-->

## Problem

<!-- What is broken, missing, or risky? Link evidence (file:line) where possible. -->

## Solution

<!-- What does this PR change, and how does that solve the problem above? -->

## Scope

<!-- What is deliberately out of scope? Which follow-up issue covers it? -->

## Verification

<!-- Paste actual results. From repo root unless docs-only (then state the docs checks performed). -->
- [ ] `npm run typecheck`
- [ ] `npm test`
- [ ] `npm run build`
- [ ] `npm run smoke`
- [ ] Docs-only: templates render, referenced paths/issues exist

## Risks / rollback

<!-- Behaviour changes, migration notes, how to revert safely. -->

## Checklist

- [ ] Type label applied (`enhancement` / `bug` / `security` / `documentation`) so release notes categorize correctly
- [ ] Linked issue: Fixes #
- [ ] Tests added/updated where behaviour changed
- [ ] Docs updated where behaviour or workflow changed
- [ ] No secrets, credentials, or local-only files (`.env`, `AGENTS.md`, `dist/`, `node_modules/`) included

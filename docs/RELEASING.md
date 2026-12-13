# Releasing

## CI (`.github/workflows/ci.yml`)

Runs on every pull request, every push to `main`, and manually
(`workflow_dispatch`). It always covers the whole repo:

| Job | Matrix | Steps |
|---|---|---|
| CLI | Ubuntu + Windows + macOS × Node 20/22 | `npm ci` (apps/cli lockfile) → typecheck → test → build → smoke (`--version`/`help`) → `npm pack --dry-run`; tarball artifact on Ubuntu+Node 20 |
| Website | Ubuntu × Node 20/22 | `npm ci` (website lockfile) → Next.js production build |

Installing directly in `apps/cli` (instead of the root workspace shell)
avoids the root `postinstall` double-install. Website preview builds on
Vercel are separate and path-filtered (see issue #27): GitHub Actions CI
always runs in full.

## Release CD (`.github/workflows/release.yml`)

Triggered by pushing a `v*.*.*` tag, or manually via `workflow_dispatch`.

1. **Verify** — fails unless `apps/cli/package.json` version ==
   `src/utils/version.ts` `CODETHON_VERSION` == tag (minus the `v` prefix).
   Then typecheck → test → build → `npm pack`, uploading the tarball.
2. **GitHub Release** (tag pushes only) — creates/updates the release for
   the tag with generated notes and attaches the tarball (`gh` CLI).
3. **Publish to npm** (opt-in, see below) — `npm publish --access public`
   in the `npm-publish` environment; `prepublishOnly` re-runs the gates.

## Optional npm publishing setup

Publishing is disabled by default so releases never fail for lack of
credentials. To enable:

1. Create an npm access token with publish rights for `codethon-cli`.
2. Add it as repository secret `NPM_TOKEN` (Settings → Secrets and variables → Actions).
3. Set repository variable `NPM_PUBLISH_ENABLED=true` (Settings → Variables).

After that, tag pushes publish automatically; manual dispatches publish
only when the `publish` input is checked. Optionally enable required
reviewers on the `npm-publish` GitHub Environment for a manual approval gate.

## Cutting a release

```bash
# 1. Bump the single version source (apps/cli/package.json) on a release branch:
cd apps/cli && npm version minor --no-git-tag-version   # e.g. 1.1.0 -> 1.2.0
#    (`ct --version` derives from package.json — no second file to edit)
# 2. Run the gates locally (see CONTRIBUTING.md), commit, open + merge the PR
# 3. Tag the merge commit on main and push the tag:
git tag -a v1.2.0 -m "v1.2.0"
git push origin v1.2.0
```

The release workflow asserts the built binary's `--version` equals
`package.json` and (for tag pushes) the tag, before packing.

Rollback: delete the GitHub Release/tag to stop distribution of that
version from GitHub, and `npm deprecate codethon-cli@<version> "<reason>"`
for npm (published versions cannot be unpublished after the grace window).

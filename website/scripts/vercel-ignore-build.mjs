// Vercel ignoreCommand: exit 0 = skip this build, exit 1 = build.
// Skip preview builds when the diff does not touch website/ so CLI-only PRs
// do not trigger a full Next.js website rebuild (issue #27). Production
// deployments are never skipped, and any failure to determine the diff
// fails open to building.
import { execFileSync } from 'node:child_process';

const SKIP = 0;
const BUILD = 1;
const SHA_RE = /^[0-9a-f]{7,40}$/i;

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function diffNames(range) {
  return git(['diff', '--name-only', range]).split('\n').map((line) => line.trim()).filter(Boolean);
}

function changedFiles() {
  const ranges = [];
  const previous = process.env.VERCEL_GIT_PREVIOUS_SHA;
  if (previous && SHA_RE.test(previous)) ranges.push(`${previous}..HEAD`);
  try {
    const base = git(['merge-base', 'HEAD', 'origin/main']).trim();
    if (SHA_RE.test(base)) ranges.push(`${base}..HEAD`);
  } catch {
    // no origin/main ref locally; fall through to HEAD^
  }
  ranges.push('HEAD^..HEAD');
  for (const range of ranges) {
    try {
      return diffNames(range);
    } catch {
      // try the next strategy
    }
  }
  return null;
}

if (process.env.VERCEL_ENV === 'production') {
  process.exit(BUILD);
}

const files = changedFiles();
if (files === null) {
  process.exit(BUILD);
}

const touchesWebsite = files.some((file) => file === 'website' || file.startsWith('website/'));
process.exit(touchesWebsite ? BUILD : SKIP);

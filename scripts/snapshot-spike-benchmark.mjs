#!/usr/bin/env node
/**
 * Git-shadow snapshot spike benchmark (#153, epic #159).
 *
 * Reproduces the per-iteration snapshot cost measurements behind
 * ADR 0002 on a copy of this repo's apps/cli/src tree:
 *   node scripts/snapshot-spike-benchmark.mjs [--keep]
 *
 * Method: a throwaway shadow git dir (GIT_DIR outside the work tree,
 * GIT_WORK_TREE = the copied project, dedicated GIT_INDEX_FILE).
 * Each simulated agent step edits 1-3 files, then snapshots via
 * `git add` + `git write-tree` + `git commit-tree`. A capped variant
 * skips files over 2 MiB (the ADR's proposed cap). Attribution is
 * checked with `git diff-tree --name-only` between consecutive trees.
 * All work happens in a temp dir; the real repo is never touched.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { randomBytes } from 'node:crypto';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1')), '..');
const keep = process.argv.includes('--keep');
const SIZE_CAP_BYTES = 2 * 1024 * 1024;

function git(env, args, opts = {}) {
  return execFileSync(opts.bin ?? 'git', args, {
    env: { ...process.env, ...env },
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
    ...opts,
  });
}

function dirSize(dir) {
  let total = 0;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) total += dirSize(p);
    else total += fs.statSync(p).size;
  }
  return total;
}

function listProjectFiles(project, shadowEnv) {
  const out = git(shadowEnv, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: project });
  return out.split('\0').filter(Boolean);
}

function snapshot(project, shadowEnv, capped) {
  const started = performance.now();
  let skipped = [];
  if (capped) {
    // Exclude oversize files BEFORE adding: evict-after-add still
    // hashes the blob into the object store (measured in draft 2).
    // One batched `git add -A -- <keep…>`; deleted tracked paths stay
    // in the list so their removal is recorded.
    const cachedOut = git(shadowEnv, ['ls-files', '-z', '--cached'], { cwd: project });
    const cached = new Set(cachedOut.split('\0').filter(Boolean));
    const files = listProjectFiles(project, shadowEnv);
    const keep = [];
    for (const rel of files) {
      let size;
      try {
        size = fs.statSync(path.join(project, rel)).size;
      } catch {
        keep.push(rel); // deleted tracked path: record the deletion
        continue;
      }
      if (size > SIZE_CAP_BYTES) skipped.push(rel);
      else keep.push(rel);
    }
    if (keep.length) git(shadowEnv, ['add', '-A', '--', ...keep], { cwd: project });
    // Tracked-but-oversize files: evict once so the tree excludes them.
    for (const rel of skipped) {
      if (cached.has(rel)) {
        try {
          git(shadowEnv, ['rm', '-r', '--cached', '--ignore-unmatch', '-q', '--', rel], { cwd: project });
        } catch {
          /* already gone */
        }
      }
    }
  } else {
    git(shadowEnv, ['add', '-A', '.'], { cwd: project });
  }
  const tree = git(shadowEnv, ['write-tree'], { cwd: project }).trim();
  const commit = git(shadowEnv, ['commit-tree', tree, '-m', 'snapshot'], { cwd: project }).trim();
  return { tree, commit, ms: performance.now() - started, skipped };
}

function main() {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-snapshot-spike-'));
  const project = path.join(work, 'project');
  fs.mkdirSync(path.join(project, 'src'), { recursive: true });
  fs.cpSync(path.join(repoRoot, 'apps/cli/src'), path.join(project, 'src'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, '.gitignore'), path.join(project, '.gitignore'));
  // A 200KB payload file, like the edit in the original spike notes.
  fs.writeFileSync(path.join(project, 'src', 'payload-200kb.txt'), 'x'.repeat(200 * 1024));


  const srcFiles = fs.readdirSync(path.join(project, 'src'), { recursive: true }).filter((f) => fs.statSync(path.join(project, 'src', f)).isFile());
  const edits = [
    // [description, apply]
    ['initial snapshot', () => {}],
    ['edit 1 file', () => appendTo('src/index.ts')],
    ['edit 3 files', () => { appendTo('src/cil/tools.ts'); appendTo('src/cil/job-loop.ts'); appendTo('src/commands/repl.ts'); }],
    ['no-op step (skip-if-unchanged check)', () => {}],
    ['create new file', () => fs.writeFileSync(path.join(project, 'src', 'new-file.ts'), 'export const x = 1;\n')],
    ['edit payload + 1 file', () => { appendTo('src/payload-200kb.txt'); appendTo('src/utils/logger.ts'); }],
    ['delete a file', () => fs.rmSync(path.join(project, 'src', 'new-file.ts'))],
    ['create 3MiB untracked blob', () => fs.writeFileSync(path.join(project, 'blob-3mib.bin'), randomBytes(3 * 1024 * 1024))],
    ['edit 2 files', () => { appendTo('src/llm/model-registry.ts'); appendTo('src/utils/formatters.ts'); }],
    ['no-op step', () => {}],
    ['delete blob', () => fs.rmSync(path.join(project, 'blob-3mib.bin'))],
    ['edit 1 file', () => appendTo('src/acp/acp-server.ts')],
  ];
  function appendTo(rel) {
    const abs = path.join(project, rel);
    fs.appendFileSync(abs, `\n// spike edit ${Date.now()}\n`);
  }

  for (const capped of [false, true]) {
    // Fresh shadow per variant so stores are comparable.
    const variantShadow = path.join(work, capped ? 'shadow-capped.git' : 'shadow-full.git');
    git({}, ['init', '-q', variantShadow]);
    const gitDir = path.join(variantShadow, '.git');
    git({ GIT_DIR: gitDir }, ['config', 'user.email', 'spike@example.invalid']);
    git({ GIT_DIR: gitDir }, ['config', 'user.name', 'snapshot-spike']);
    git({ GIT_DIR: gitDir }, ['config', 'core.autocrlf', 'false']);
    const env = { GIT_DIR: gitDir, GIT_WORK_TREE: project, GIT_INDEX_FILE: path.join(gitDir, 'index') };
    console.log(`\n=== variant: ${capped ? 'capped (2MiB file cap)' : 'uncapped'} ===`);
    let prevTree = null;
    const times = [];
    edits.forEach(([label, apply], i) => {
      apply();
      const { tree, ms, skipped } = snapshot(project, env, capped);
      times.push(ms);
      let changed = [];
      if (prevTree && prevTree !== tree) {
        changed = git(env, ['diff-tree', '--no-commit-id', '--name-only', '-r', prevTree, tree])
          .split('\n')
          .filter(Boolean);
      }
      console.log(
        `step ${String(i).padStart(2)} ${label}: ${ms.toFixed(1)}ms tree=${tree.slice(0, 8)} changed=[${changed.join(', ')}]${skipped.length ? ` skipped=[${skipped.join(', ')}]` : ''}`,
      );
      prevTree = tree;
    });
    const sorted = [...times].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const objectsDir = path.join(gitDir, 'objects');
    console.log(
      `median=${median.toFixed(1)}ms min=${sorted[0].toFixed(1)}ms max=${sorted[sorted.length - 1].toFixed(1)}ms mean=${(times.reduce((a, b) => a + b, 0) / times.length).toFixed(1)}ms shadowStore=${dirSize(objectsDir)} bytes`,
    );
  }

  console.log(`\nproject files copied: ${srcFiles.length}; scratch dir: ${work}${keep ? ' (kept)' : ''}`);
  if (!keep) fs.rmSync(work, { recursive: true, force: true });
}

main();

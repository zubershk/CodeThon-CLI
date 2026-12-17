#!/usr/bin/env node
/**
 * Standalone-binary spike builder (#170, epic #159): Node SEA.
 * Reproduces the ADR 0003 measurements on Windows:
 *   npm run build  (for the node-dist comparison baseline)
 *   node scripts/binary-spike-sea.mjs [--keep]
 *
 * Findings baked into this script (see ADR 0003):
 * - The shipped ESM bundle cannot be a SEA entry on Node 22 (SEA
 *   loads entries as CommonJS regardless of .mjs extension) AND it
 *   externalizes npm deps, so it is not standalone anyway.
 * - A fully-bundled CJS variant (tsup API, noExternal: all) is
 *   standalone (verified by running it from a bare temp dir) and
 *   is the SEA entry used here.
 * Requires: root `npm install` (tsup + postject via npx on first
 * run), Node >= 20. Windows prototype; macOS/Linux use the same
 * blob + postject flow on their node binaries in CI (ADR 0003).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([a-zA-Z]:)/, '$1')), '..');
const cliRoot = path.join(repoRoot, 'apps', 'cli');
const distFile = path.join(cliRoot, 'dist', 'index.js');
const keep = process.argv.includes('--keep');

if (!fs.existsSync(distFile)) {
  console.error('dist not built; run npm run build first');
  process.exit(1);
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'codethon-sea-spike-'));
const blob = path.join(work, 'sea-prep.blob');
const exe = path.join(work, process.platform === 'win32' ? 'ct-sea.exe' : 'ct-sea');
const cjsDir = path.join(work, 'cjs');
const seaMain = path.join(cjsDir, 'index.cjs');

console.log(`work dir: ${work}`);
// Fully-bundled CJS via the tsup API (the CLI has no --no-external
// flag). Import AFTER chdir: tsup/esbuild resolve entries against
// the cwd captured around import time.
process.chdir(cliRoot);
const { build } = await import('tsup');
await build({
  entry: ['src/index.ts'],
  format: ['cjs'],
  outDir: cjsDir,
  clean: true,
  dts: false,
  sourcemap: false,
  minify: true,
  splitting: false,
  loader: { '.txt': 'text' },
  noExternal: [/.*/],
  target: 'node20',
  platform: 'node',
  bundle: true,
  treeshake: true,
  silent: true,
});
console.log(`cjs bundle bytes: ${fs.statSync(seaMain).size}`);
const standaloneCheck = spawnSync(process.execPath, [seaMain, '--version'], { encoding: 'utf-8', cwd: work });
console.log(`standalone cjs --version: ${String(standaloneCheck.stdout).trim()} (exit ${standaloneCheck.status})`);

const seaConfig = path.join(work, 'sea-config.json');
fs.writeFileSync(
  seaConfig,
  JSON.stringify({ main: seaMain, output: blob, disableExperimentalSEAWarning: true }, null, 2),
);
execFileSync(process.execPath, ['--experimental-sea-config', seaConfig], { stdio: 'inherit', cwd: cliRoot });
fs.copyFileSync(process.execPath, exe);

const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
execFileSync(
  npx,
  ['-y', 'postject', exe, 'NODE_SEA_BLOB', blob, '--sentinel-fuse', 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2'],
  { stdio: 'inherit', shell: process.platform === 'win32', cwd: cliRoot },
);

const smokeEnv = { ...process.env, CODETHON_HOME: path.join(work, 'home') };
function run(file, args) {
  const r = spawnSync(file, args, { encoding: 'utf-8', env: smokeEnv, timeout: 60_000, cwd: cliRoot });
  return r.stdout || r.stderr || '';
}

function timed(label, fn, runs = 5) {
  const times = [];
  for (let i = 0; i < runs; i++) {
    const start = performance.now();
    const out = fn();
    times.push(performance.now() - start);
    if (i === 0) console.log(`${label} (first run):\n${String(out).split('\n').slice(0, 3).join('\n')}`);
  }
  times.sort((a, b) => a - b);
  console.log(
    `${label}: median=${times[Math.floor(times.length / 2)].toFixed(0)}ms min=${times[0].toFixed(0)}ms runs=[${times.map((t) => t.toFixed(0)).join(', ')}]`,
  );
}

console.log(`esm dist bytes: ${fs.statSync(distFile).size}`);
console.log(`node bytes: ${fs.statSync(process.execPath).size}`);
console.log(`sea exe bytes: ${fs.statSync(exe).size}`);
timed('node dist --version', () => run(process.execPath, [distFile, '--version']));
timed('sea --version', () => run(exe, ['--version']));
timed('node dist help', () => run(process.execPath, [distFile, 'help']));
timed('sea help', () => run(exe, ['help']));
console.log('scratch kept:', work, keep);
if (!keep) fs.rmSync(work, { recursive: true, force: true });

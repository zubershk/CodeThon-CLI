#!/usr/bin/env node
/**
 * Ad-hoc CPU profile summarizer (dev tooling, not shipped):
 *   node --cpu-prof --cpu-prof-dir=<dir> apps/cli/dist/index.js --version
 *   node scripts/cpu-profile-summary.mjs <dir> [topN]
 * Aggregates self-time samples per call frame (function @ file) and
 * prints the top offenders plus per-file totals, so startup work is
 * attributed to real modules instead of guesses.
 */
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const topN = Number(process.argv[3] ?? 25);
if (!dir || !fs.existsSync(dir)) {
  console.error('usage: node scripts/cpu-profile-summary.mjs <cpuprofile-dir> [topN]');
  process.exit(1);
}
const file = fs
  .readdirSync(dir)
  .filter((f) => f.endsWith('.cpuprofile'))
  .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
  .sort((a, b) => b.t - a.t)[0];
if (!file) {
  console.error(`no .cpuprofile found in ${dir}`);
  process.exit(1);
}
const profile = JSON.parse(fs.readFileSync(path.join(dir, file.f), 'utf-8'));
const nodesById = new Map(profile.nodes.map((n) => [n.id, n]));
const selfByNode = new Map();
for (const id of profile.samples ?? []) selfByNode.set(id, (selfByNode.get(id) ?? 0) + 1);
const total = profile.samples?.length ?? 0;
const byFunction = new Map();
const byFile = new Map();
for (const [id, count] of selfByNode) {
  const node = nodesById.get(id);
  if (!node) continue;
  const frame = node.callFrame;
  const url = frame.url || '(native)';
  const key = `${frame.functionName || '(anonymous)'} ${url}:${frame.lineNumber + 1}`;
  byFunction.set(key, (byFunction.get(key) ?? 0) + count);
  byFile.set(url, (byFile.get(url) ?? 0) + count);
}
const fmt = (count) => `${((count / total) * 100).toFixed(1).padStart(5)}%  ${String(count).padStart(5)}ms`;
console.log(`profile: ${file.f}  samples: ${total}`);
console.log('\ntop functions (self time):');
for (const [key, count] of [...byFunction].sort((a, b) => b[1] - a[1]).slice(0, topN)) {
  console.log(`${fmt(count)}  ${key}`);
}
console.log('\nby file:');
for (const [url, count] of [...byFile].sort((a, b) => b[1] - a[1]).slice(0, topN)) {
  console.log(`${fmt(count)}  ${url}`);
}

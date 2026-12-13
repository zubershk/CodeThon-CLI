#!/usr/bin/env node
/**
 * Fixture formatter for format-on-edit tests (#129).
 * Usage: node format-fixture.mjs <file> [--fail|--sleep]
 * Default: appends a marker line to the file (visible transformation).
 */
import fs from 'fs';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));

if (args.includes('--fail')) {
  console.error('fixture failure');
  process.exit(3);
}
if (args.includes('--sleep')) {
  setTimeout(() => {}, 30_000);
} else if (file) {
  const content = fs.readFileSync(file, 'utf-8');
  fs.writeFileSync(file, `${content}\n--formatted--\n`, 'utf-8');
}

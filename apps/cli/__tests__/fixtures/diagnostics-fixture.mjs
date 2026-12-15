#!/usr/bin/env node
/**
 * Fixture checker for diagnostics tests (#169).
 * Usage: node diagnostics-fixture.mjs <file> [--lines|--clean|--sleep|--fail-empty]
 * Default (tsc mode): prints two tsc-format diagnostics + one banner
 * line, exits 2. --lines prints generic path:line:col diagnostics.
 */
const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--')) || 'file.txt';

if (args.includes('--sleep')) {
  setTimeout(() => {}, 30_000);
} else if (args.includes('--clean')) {
  process.exit(0);
} else if (args.includes('--fail-empty')) {
  process.exit(3);
} else if (args.includes('--lines')) {
  console.log(`${file}:10:2: error: second generic problem`);
  console.log(`${file}:12: warning: line-only problem`);
  console.log('a banner line that is not a diagnostic');
  process.exit(1);
} else {
  console.log(`${file}(3,5): error TS2322: Type 'string' is not assignable to type 'number'.`);
  console.log(`${file}(7,1): warning TS6133: 'x' is declared but its value is never read.`);
  console.log('somebanner line that is not a diagnostic');
  process.exit(2);
}

/**
 * Adversarial guards for test-suite quality.
 *
 * These are real assertions, not reports: each scan must find zero
 * occurrences of the anti-pattern, and each scan first asserts it
 * actually found the test suite (so a wrong cwd cannot pass vacuously).
 * This file excludes itself from scans because its own regex literals
 * contain the patterns being searched for.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const SELF = 'adversarial.test.ts';

function findTestFilesInDir(dir: string): string[] {
  const testFiles: string[] = [];

  function walkDir(d: string) {
    const entries = fs.readdirSync(d, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(d, entry.name);
      if (entry.isDirectory() && !fullPath.includes('node_modules')) {
        walkDir(fullPath);
      } else if ((entry.name.endsWith('.test.ts') || entry.name.endsWith('.test.tsx')) && entry.name !== SELF) {
        testFiles.push(fullPath);
      }
    }
  }

  walkDir(dir);
  return testFiles;
}

function scanAllTests(pattern: RegExp): string[] {
  const testFiles = findTestFilesInDir('__tests__');
  // Anti-vacuity guard: fail loudly if the scan ran in the wrong directory.
  expect(testFiles.length).toBeGreaterThan(100);
  return testFiles.filter((tf) => pattern.test(fs.readFileSync(tf, 'utf-8')));
}

describe('Adversarial Test Review - Focused Tests', () => {
  it('contains no focused tests (.only) that would silently skip the rest of a file', () => {
    expect(scanAllTests(/\.only\(/)).toEqual([]);
  });
});

describe('Adversarial Test Review - Order Dependence', () => {
  it('contains no persistent counter variables shared across tests', () => {
    expect(scanAllTests(/\b(?:let|const)\s+counter\b/)).toEqual([]);
  });
});

describe('Adversarial Test Review - Mock Drift', () => {
  it('contains no mocks with broad any/unknown return values', () => {
    const broad = scanAllTests(/mockReturnValue\([^)]*\b(?:any|unknown)\b/);
    // The regex above is written without the dot so this file's own
    // source does not need exclusion for that pattern; still assert
    // against the scanned (self-excluded) file list.
    expect(broad).toEqual([]);
  });
});

export { findTestFilesInDir };

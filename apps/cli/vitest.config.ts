import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'url';
import { dirname, resolve } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  resolve: {
    alias: {
      '@codethon/llm-client': resolve(__dirname, 'src/vendor/llm-client/index.ts'),
      '@codethon/shared-types': resolve(__dirname, 'src/vendor/shared-types/index.ts'),
    },
  },
  test: {
    globals: true,
    environment: 'node',
    setupFiles: [resolve(__dirname, '__tests__/setup.ts')],
    include: ['__tests__/**/*.test.ts'],
    sequence: {
      sequencer: class {
        sort(files: string[]) {
          return files;
        }
      },
    },
    // vitest 4+ removed poolOptions: singleFork is now maxWorkers: 1
    // (isolation stays at its default so each file gets a fresh module
    // graph, matching the old singleFork semantics).
    pool: 'forks',
    maxWorkers: 1,
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'json-summary'],
      include: ['src/**/*.ts'],
      // Vendor shims are thin type/adapter mirrors exercised through
      // the real modules; counting them would distort the ratchet.
      exclude: ['src/vendor/**'],
      // Ratchet thresholds (#135): set just below the 2026-12 measured
      // baseline (lines/statements 57.8, functions 63.0, branches 75.4
      // on Windows; Linux/macOS run two extra symlink tests). Raise
      // these as coverage grows; never lower without noting why here.
      thresholds: {
        lines: 55,
        functions: 60,
        branches: 70,
        statements: 55,
      },
    },
  },
});

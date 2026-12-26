import { defineConfig } from 'tsup';

export default defineConfig({
  // Entries: the CLI binary, the importable JS SDK client
  // (codethon-cli/client), which the READMEs document, and the eval
  // runner (`npm run eval`, real-model trials against dist/eval.js).
  entry: ['src/index.ts', 'src/client.ts', 'src/evals/eval.ts'],
  format: ['esm'],
  outDir: 'dist',
  clean: true,
  dts: false,
  sourcemap: true,
  minify: true,
  // Chunk splitting keeps lazily-imported commands (and their heavy deps)
  // out of the startup path; dist/index.js stays the bin entry.
  splitting: true,
  loader: {
    '.txt': 'text',
  },
  noExternal: ['@codethon/llm-client', '@codethon/shared-types'],
  target: 'node20',
  platform: 'node',
  bundle: true,
  treeshake: true,
});

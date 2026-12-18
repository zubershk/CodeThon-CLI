import { defineConfig } from 'tsup';

export default defineConfig({
  entry: ['src/index.ts'],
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

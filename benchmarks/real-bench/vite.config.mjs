import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const cliSrc = path.join(here, '..', '..', 'apps', 'cli', 'src');

export default {
  resolve: {
    alias: {
      '@codethon/llm-client': path.join(cliSrc, 'vendor', 'llm-client', 'index.ts'),
      '@codethon/shared-types': path.join(cliSrc, 'vendor', 'shared-types', 'index.ts'),
    },
  },
};

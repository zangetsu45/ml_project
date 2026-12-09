import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@marico/domain': path.resolve(__dirname, 'packages/domain/src/index.ts'),
      '@marico/data': path.resolve(__dirname, 'packages/data/src/index.ts'),
      '@marico/conversation': path.resolve(__dirname, 'packages/conversation/src/index.ts'),
      '@marico/llm': path.resolve(__dirname, 'packages/llm/src/index.ts'),
      '@marico/voice': path.resolve(__dirname, 'packages/voice/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    server: {
      deps: {
        external: [/^node:/],
      },
    },
  },
});

import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/graph-benchmark/{window,traces}.test.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 600_000,
    hookTimeout: 150_000,
    teardownTimeout: 30_000,
  },
});

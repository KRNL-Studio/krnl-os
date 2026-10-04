import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    include: ['convex/**/*.test.ts', 'tests/**/*.test.ts', 'server/**/*.test.ts'],
    testTimeout: 30_000,
  },
});

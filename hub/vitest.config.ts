import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // The component publishes extensionless ESM imports. Transform them like
    // the production server bundle instead of handing them directly to Node.
    server: { deps: { inline: ['@convex-dev/prosemirror-sync'] } },
    environment: 'node',
    include: ['convex/**/*.test.ts', 'tests/**/*.test.ts', 'server/**/*.test.ts'],
    testTimeout: 30_000,
  },
});

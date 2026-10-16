import { configDefaults, defineConfig } from 'vitest/config';

const backend = {
  // Transform the component's extensionless ESM imports as the server bundle does.
  server: { deps: { inline: ['@convex-dev/prosemirror-sync'] } },
  environment: 'node' as const,
  testTimeout: 30_000,
  // The local test Postgres from hub/AGENTS.md unless CI or the caller names another, so
  // suites and scripts that read the variable directly need no default of their own.
  env: { ATLAS_TEST_DATABASE_URL: process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres' },
};

export default defineConfig({
  test: {
    ...backend,
    // Measure latency after the other suites finish their DDL and concurrent writes.
    projects: [
      {
        extends: false,
        test: {
          ...backend,
          name: 'app',
          include: ['convex/**/*.test.ts', 'tests/**/*.test.ts', 'server/**/*.test.ts', 'src/databases/**/*.test.ts'],
          exclude: [...configDefaults.exclude, '**/*.performance.test.ts'],
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: false,
        test: {
          ...backend,
          name: 'database-performance',
          include: ['convex/databases.performance.test.ts', 'convex/databaseRelations.performance.test.ts', 'convex/databaseSubitems.performance.test.ts'],
          maxWorkers: 1,
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});

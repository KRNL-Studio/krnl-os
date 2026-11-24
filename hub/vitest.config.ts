import { configDefaults, defineConfig } from 'vitest/config';

// The kit's processes a test starts are not the Claude Code session that ran the tests: with its session id
// and messaging socket they reported to it and pushed into it (KOB-131).
for (const name of Object.keys(process.env)) if (name.startsWith('CLAUDE_CODE_')) delete process.env[name];

const backend = {
  // Transform the component's extensionless ESM imports as the server bundle does.
  server: { deps: { inline: ['@convex-dev/prosemirror-sync'] } },
  environment: 'node' as const,
  // Large corpus tests (e.g. 237-doc paginated search) can exceed 30s on the 2-vCPU CI guest.
  testTimeout: 60_000,
  // Set per project because `extends: false` projects below do not inherit CLI `--hookTimeout`.
  // Closing a large fixture drains pending transactions before dropping its schema.
  hookTimeout: 30_000,
  // The local test Postgres from hub/AGENTS.md unless CI or the caller names another, so
  // suites and scripts that read the variable directly need no default of their own.
  env: { ATLAS_TEST_DATABASE_URL: process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres' },
};

// Writes to one large document, run once the rest have finished. Beside thousands of short serializable
// transactions from the other suites, Postgres cancelled their long ones as false conflicts (pivots, and
// conflicts out to old committed transactions) until the engine's 16 retries ran out. Alone they pass, under
// any CPU load (KOB-131).
const LONG_TRANSACTIONS = ['convex/documentRevisions.test.ts'];

export default defineConfig({
  test: {
    ...backend,
    // Measure latency after the other suites finish their DDL and concurrent writes.
    projects: [
      {
        extends: false,
        resolve: { tsconfigPaths: true },
        test: {
          ...backend,
          name: 'app',
          include: ['convex/**/*.test.ts', 'tests/**/*.test.ts', 'server/**/*.test.ts', 'src/databases/**/*.test.ts', 'src/components/intelligent-ui/**/*.test.{ts,tsx}', 'src/homes/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, '**/*.performance.test.ts', ...LONG_TRANSACTIONS],
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: false,
        test: {
          ...backend,
          name: 'long-transactions',
          include: LONG_TRANSACTIONS,
          maxWorkers: 1,
          sequence: { groupOrder: 3 },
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

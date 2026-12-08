import { readFileSync } from 'node:fs';
import { configDefaults, defineConfig } from 'vitest/config';

// The kit's processes a test starts are not the Claude Code session that ran the tests: with its session id
// and messaging socket they reported to it and pushed into it (KOB-131).
for (const name of Object.keys(process.env)) if (name.startsWith('CLAUDE_CODE_')) delete process.env[name];

const common = {
  environment: 'node' as const,
  // Large corpus tests (e.g. 237-doc paginated search) can exceed 30s on the 2-vCPU CI guest.
  testTimeout: 60_000,
  // Set per project because `extends: false` projects below do not inherit CLI `--hookTimeout`.
  // Closing a large fixture drains pending transactions before dropping its schema.
  hookTimeout: 30_000,
};

const backend = {
  ...common,
  // Transform the component's extensionless ESM imports as the server bundle does.
  server: { deps: { inline: ['@convex-dev/prosemirror-sync'] } },
  // The local test Postgres from hub/AGENTS.md unless CI or the caller names another, so
  // suites and scripts that read the variable directly need no default of their own.
  env: { ATLAS_TEST_DATABASE_URL: process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres' },
};

// Tests outside the backend directories that use its code, its source or the Postgres harness.
// Hub CI reads the same paths when deciding whether a change needs the legacy suite.
const LEGACY_TESTS = [
  'convex/**/*.test.ts',
  'server/**/*.test.ts',
  ...readFileSync(new URL('./vitest.legacy-files.txt', import.meta.url), 'utf8').trim().split(/\r?\n/),
];

// Writes to one large document, run once the rest have finished. Beside thousands of short serializable
// transactions from the other suites, Postgres cancelled their long ones as false conflicts (pivots, and
// conflicts out to old committed transactions) until the engine's 16 retries ran out. Alone they pass, under
// any CPU load (KOB-131).
const LONG_TRANSACTIONS = ['convex/documentRevisions.test.ts'];

export default defineConfig({
  test: {
    // Measure latency after the other suites finish their DDL and concurrent writes.
    projects: [
      {
        extends: false,
        resolve: { tsconfigPaths: true },
        test: {
          ...common,
          name: 'app',
          include: ['tests/**/*.test.ts', 'src/databases/**/*.test.{ts,tsx}', 'src/components/intelligent-ui/**/*.test.{ts,tsx}', 'src/homes/**/*.test.{ts,tsx}', 'src/appPages/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, ...LEGACY_TESTS],
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: false,
        resolve: { tsconfigPaths: true },
        test: {
          ...backend,
          name: 'legacy',
          include: LEGACY_TESTS,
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

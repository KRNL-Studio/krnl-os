import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

/* The main screens end to end (tests/screens): this checkout's app and its real /api, on the local test Postgres,
   signed in and seeded by the verify skill (.claude/skills/verify). `npm run test:screens` starts an instance
   and stops it after, or uses the one already running for this checkout. See tests/screens/README.md. */
// Reports and traces go outside the checkout: in CI the runner's temp folder, which the job uploads on a failure.
const out = process.env.RUNNER_TEMP ?? tmpdir();

export default defineConfig({
  testDir: './tests/screens',
  testMatch: '*.spec.ts',
  globalSetup: './tests/screens/global-setup.mjs',
  timeout: 60_000,
  expect: { timeout: 15_000 },
  // One instance and one seeded workspace; each test makes what it changes, so the order does not matter.
  workers: process.env.SCREENS_WORKERS ? Number(process.env.SCREENS_WORKERS) : 2,
  forbidOnly: !!process.env.CI,
  reporter: process.env.CI
    ? [['list'], ['html', { outputFolder: join(out, 'krnl-screens-report'), open: 'never' }]]
    : [['list']],
  outputDir: join(out, 'krnl-screens-results'),
  use: {
    browserName: 'chromium',
    viewport: { width: 1365, height: 900 },
    colorScheme: 'light',
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
});

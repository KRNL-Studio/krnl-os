import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '@playwright/test';

// Browser checks of the primitives on the design preview (tests/e2e). No backend: `npm run preview:design` serves it.
const port = Number(process.env.E2E_PORT ?? 3059);

export default defineConfig({
  testDir: './tests/e2e',
  testMatch: '*.spec.ts',
  timeout: 30000,
  workers: 1,
  reporter: [['list']],
  outputDir: join(tmpdir(), 'krnl-e2e-results'),
  use: { baseURL: `http://localhost:${port}`, browserName: 'chromium', viewport: { width: 1440, height: 900 } },
  webServer: { command: `npm run preview:design -- --port ${port} --strictPort`, url: `http://localhost:${port}/preview/gallery/`, reuseExistingServer: true, timeout: 120000 },
});

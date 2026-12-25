import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';
import { sortTests } from './scripts/plain-tests.ts';

// The kit's processes a test starts are not the Claude Code session that ran the tests: with its session id
// and messaging socket they reported to it and pushed into it (KOB-131).
for (const name of Object.keys(process.env)) if (name.startsWith('CLAUDE_CODE_')) delete process.env[name];

const { plain } = sortTests(fileURLToPath(new URL('.', import.meta.url)));

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    environment: 'node',
    testTimeout: 60_000,
    hookTimeout: 30_000,
    projects: [
      {
        extends: true,
        test: {
          name: 'app',
          include: ['tests/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
          exclude: ['**/node_modules/**', ...plain],
        },
      },
      // Files that can share a process (scripts/plain-tests.ts).
      { extends: true, test: { name: 'plain', include: plain, isolate: false } },
    ],
  },
});

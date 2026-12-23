import { defineConfig } from 'vitest/config';

// The kit's processes a test starts are not the Claude Code session that ran the tests: with its session id
// and messaging socket they reported to it and pushed into it (KOB-131).
for (const name of Object.keys(process.env)) if (name.startsWith('CLAUDE_CODE_')) delete process.env[name];

export default defineConfig({
  resolve: { tsconfigPaths: true },
  test: {
    name: 'app',
    environment: 'node',
    include: ['tests/**/*.test.{ts,tsx}', 'src/**/*.test.{ts,tsx}'],
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});

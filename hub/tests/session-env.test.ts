// KOB-131: the device kit's processes a test starts must not take the running Claude Code session as theirs.
// vitest.config.ts drops its variables; run the suite with CLAUDE_CODE_SESSION_ID set to see this hold.
import { spawnSync } from 'node:child_process';
import { expect, test } from 'vitest';

test("a test's child processes are not told the session that ran the tests", () => {
  const seen = spawnSync(
    process.execPath,
    ['-e', 'console.log(Object.keys(process.env).filter((n) => n.startsWith("CLAUDE_CODE_")).join(","))'],
    {
      encoding: 'utf8',
    },
  );
  expect(seen.stdout.trim()).toBe('');
});

// An issue's page says when it was "Updated", which is its latest activity, and the list sorts on the
// same moment (`updatedAt`). `addActivity` (convex/lib/issueActivity.ts) writes the activity and stamps
// the issue in one step. A file that writes the activity itself would leave the sort behind (KOB-20).
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

const CONVEX = path.join(__dirname, '..', 'convex');

/** Every source file under convex/, as paths relative to it. Not the generated code or the tests. */
function sourceFiles(dir: string): string[] {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return entry.name === '_generated' ? [] : sourceFiles(full);
      return /\.tsx?$/.test(entry.name) && !/\.(test|d)\.tsx?$/.test(entry.name) ? [full] : [];
    })
    .sort();
}

test('only addActivity writes on an issue, so the issue is stamped as updated', () => {
  const writers = sourceFiles(CONVEX)
    .filter((file) => /insert\(\s*'issueActivity'/.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(CONVEX, file));
  expect(
    writers,
    "Write on an issue's activity with addActivity() from lib/issueActivity.ts, which also sets updatedAt.",
  ).toEqual(['lib/issueActivity.ts']);
});

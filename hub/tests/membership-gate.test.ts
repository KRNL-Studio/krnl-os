// A person who leaves a workspace, or is removed from it, goes through `endMembership` (convex/members.ts),
// which revokes their device keys, connections and codes as well as marking them removed. A second way to
// mark someone removed would leave all of that working, and a person let back in with a room code would
// get it back (KOB-17).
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

test('only endMembership marks a person removed, so what acted for them is revoked too', () => {
  const writers = sourceFiles(CONVEX)
    .filter((file) => /patch\(\s*'members',[^;]*removed: true/.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(CONVEX, file));
  expect(
    writers,
    'Mark a member removed with endMembership() in members.ts (members.leave and members.remove).',
    // databaseForms.ts removes a deleted form's own actor, which is never a person.
  ).toEqual(['databaseForms.ts', 'members.ts']);
});

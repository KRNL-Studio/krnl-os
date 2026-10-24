// History is one person's private data. A device key reaches it only through `historyOwner`
// (convex/history.ts), which refuses runs, invited agents and devices holding someone else's run
// (KOB-26: a second route read it with only a "not revoked" check). This keeps a new file from
// opening a third route: whoever adds one adds it here on purpose, and reads the comment first.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

const CONVEX = path.join(__dirname, '..', 'convex');
const TABLES = /history(Sessions|Messages|Items|Nodes)/;

/** Every source file under convex/ (helpers in lib/ included), as paths relative to it. Not the generated code or the tests. */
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

test('only the known files touch the history tables', () => {
  const files = sourceFiles(CONVEX)
    .filter((file) => TABLES.test(fs.readFileSync(file, 'utf8')))
    .map((file) => path.relative(CONVEX, file));
  // lib/purge.ts only says whose history goes when an account is deleted (KOB-35); it opens no way to read it.
  expect(
    files,
    'A new file reads history. Signed-in routes use requireUser (as historyWeb.ts does). Anything that holds a ' +
      'device key must get the owner from historyOwner() in history.ts, never from key.createdBy.',
  ).toEqual(['agentApi.ts', 'history.ts', 'historyWeb.ts', 'lib/purge.ts', 'schema.ts']);
});

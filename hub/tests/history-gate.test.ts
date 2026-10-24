// History is one person's private data. A device key reaches it only through `historyOwner`
// (convex/history.ts), which refuses runs, invited agents and devices holding someone else's run
// (KOB-26: a second route read it with only a "not revoked" check). This keeps a new file from
// opening a third route: whoever adds one adds it here on purpose, and reads the comment first.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';

const CONVEX = path.join(__dirname, '..', 'convex');
const TABLES = /history(Sessions|Messages|Items|Nodes)/;

test('only the known files touch the history tables', () => {
  const files = fs
    .readdirSync(CONVEX)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts') && !f.endsWith('.d.ts'))
    .filter((f) => TABLES.test(fs.readFileSync(path.join(CONVEX, f), 'utf8')));
  expect(
    files,
    'A new file reads history. Signed-in routes use requireUser (as historyWeb.ts does). Anything that holds a ' +
      'device key must get the owner from historyOwner() in history.ts, never from key.createdBy.',
  ).toEqual(['agentApi.ts', 'history.ts', 'historyWeb.ts', 'schema.ts']);
});

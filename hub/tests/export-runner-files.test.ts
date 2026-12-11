// @vitest-environment happy-dom
// The files phase of an export on its own, with a run already staged at that point: a file that is gone
// is noted and left out.
import { expect, test } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import { keyOf, runExport, type Deps, type Target } from '../src/export/runner';
import { memoryStaging, type Run } from '../src/export/staging';

const target: Target = { scope: 'workspace', workspaceId: 'w1' as Id<'workspaces'> };

function stagedRun(count: number) {
  const staging = memoryStaging();
  const run: Run = {
    key: keyOf(target),
    scope: 'workspace',
    workspaceId: 'w1',
    startedAt: Date.now(),
    plan: { scope: 'workspace', name: 'Studio', by: 'Rohit', tables: [], skipped: [], removed: [] },
    phase: 'files',
    table: 0,
    cursor: null,
    counts: {},
    warnings: [],
    moreWarnings: 0,
    texts: [],
    attachments: Array.from({ length: count }, (_, i) => ({ storageId: `s${i}`, name: `f${i}.png` })),
    seq: 0,
  };
  staging.runs.set(run.key, run);
  return staging;
}

const links: Deps['query'] = async (_ref, args) =>
  (args.storageIds as string[]).map((storageId) => ({ storageId, url: `https://files.test/${storageId}` }));

test('a file the server answers 404 for is noted as not exported, and the export still finishes', async () => {
  const staging = stagedRun(2);
  const done = await runExport(
    target,
    {
      query: links,
      staging,
      paceMs: 0,
      sleep: async () => {},
      fetchFile: async (url) => {
        if (url.endsWith('/s0')) throw new Error('HTTP 404');
        return new Blob(['bytes']);
      },
    },
    new AbortController().signal,
  );
  expect(done.warnings).toHaveLength(1);
  expect(done.warnings[0]).toMatch(/f0\.png: not exported, because it could not be opened$/);
});

// @vitest-environment happy-dom
// The files phase of an export on its own, with a run already staged at that point: a file that is gone
// is noted and left out, and one failing file stops every file worker, not only the one that failed.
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

test('one failed file stops the other file workers before they fetch or save more', async () => {
  const staging = stagedRun(6);
  const fetched: string[] = [];
  const hold: (() => void)[] = [];
  let saves = 0;
  const save = staging.save.bind(staging);
  staging.save = async (run, chunks) => {
    saves++;
    return save(run, chunks);
  };
  const progress: number[] = [];
  const running = runExport(
    target,
    {
      query: links,
      staging,
      paceMs: 0,
      sleep: async () => {},
      // Like fetch: an aborted signal ends the request.
      fetchFile: (url, signal) => {
        fetched.push(url);
        if (url.endsWith('/s0')) return Promise.reject(new Error('HTTP 400'));
        return new Promise<Blob>((resolve, reject) => {
          signal.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')), { once: true });
          hold.push(() => resolve(new Blob(['bytes'])));
        });
      },
    },
    new AbortController().signal,
    (p) => progress.push(p.filesDone),
  );
  await expect(running).rejects.toThrow('HTTP 400');
  const savesAtStop = saves;
  const reportsAtStop = progress.length;
  // Any fetch still open comes back after the export said it stopped.
  hold.forEach((go) => go());
  // Let every settled fetch run on through its saves and reports, if anything still would.
  for (let i = 0; i < 50; i++) await Promise.resolve();
  expect(fetched).toHaveLength(3);
  expect(saves).toBe(savesAtStop);
  expect(progress).toHaveLength(reportsAtStop);
});

test('a Cancel while the file links are read fetches and saves no file', async () => {
  const staging = stagedRun(4);
  const fetched: string[] = [];
  let saves = 0;
  const save = staging.save.bind(staging);
  staging.save = async (run, chunks) => {
    saves++;
    return save(run, chunks);
  };
  const cancel = new AbortController();
  const running = runExport(
    target,
    {
      // The person cancels while the links query is still on its way.
      query: async (ref, args) => {
        cancel.abort();
        return links(ref, args);
      },
      staging,
      paceMs: 0,
      sleep: async () => {},
      fetchFile: async (url) => {
        fetched.push(url);
        return new Blob(['bytes']);
      },
    },
    cancel.signal,
  );
  await expect(running).rejects.toThrow();
  expect(fetched).toEqual([]);
  expect(saves).toBe(0);
});

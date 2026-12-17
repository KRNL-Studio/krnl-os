import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { strFromU8, unzipSync } from 'fflate';
import { afterEach, expect, test, vi } from 'vitest';
import type { Id } from '../convex/_generated/dataModel';
import { keyOf } from '../src/export/runner';

vi.mock('../src/homes/active', () => ({ activeHomeClient: () => null, activeHomeId: () => 'local' }));
const download = vi.hoisted(() => vi.fn(async (_blob: Blob, name: string) => ({ where: 'browser', name })));
vi.mock('../src/lib/saveDownload', async (original) => ({
  ...(await original<typeof import('../src/lib/saveDownload')>()),
  saveDownload: download,
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  download.mockClear();
});

test.each([true, false])(
  'Download again leaves the other window’s staged pages intact (first save succeeded: %s)',
  async (saved) => {
    vi.stubGlobal('indexedDB', new IDBFactory());
    vi.stubGlobal('IDBKeyRange', IDBKeyRange);
    // Both windows can start in the same millisecond.
    vi.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 0, 1));
    vi.resetModules();
    const a = await import('../src/export/controller');
    vi.resetModules();
    const b = await import('../src/export/controller');
    const target = { scope: 'workspace' as const, workspaceId: 'w1' as Id<'workspaces'> };
    const key = keyOf(target);
    const stop = a.subscribe(key, () => {});
    const plan = { ...target, name: 'Docs', by: 'Owner', tables: ['docs'], skipped: [], removed: [] };
    const page = (title: string, cursor: string | null) => ({
      rows: [{ title }],
      cursor,
      files: [],
      attachments: [],
      warnings: [],
    });
    if (!saved) download.mockRejectedValueOnce(new Error('Full disk'));
    await a.start(target, async (_, args) => (args.table ? page('Old', null) : plan), { fresh: true });
    expect(a.viewOf(key)).toMatchObject({ kind: 'done', download: { ok: saved } });
    const { staging, keeps } = await b.stagingOf();
    expect(keeps).toBe(true);
    expect(Boolean(await staging.load(key))).toBe(!saved);

    await b.start(
      target,
      async (_, args) => {
        if (!args.table) return plan;
        if (!args.cursor) return page('First', 'next');
        // The first page is committed before the runner asks for the second.
        await a.saveAgain(key);
        return page('Second', null);
      },
      { fresh: true },
    );
    stop();
    expect(download).toHaveBeenCalledTimes(3);
    const blob = download.mock.calls[2][0];
    const zip = unzipSync(new Uint8Array(await blob.arrayBuffer()));
    expect(strFromU8(zip['README.md'])).toContain('- docs: 2');
    expect(JSON.parse(strFromU8(zip['tables/docs.json']))).toEqual([{ title: 'First' }, { title: 'Second' }]);
    expect(await staging.load(key)).toBeNull();
  },
);

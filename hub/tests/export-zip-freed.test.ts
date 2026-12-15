// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, test, vi } from 'vitest';

vi.mock('../src/homes/active', () => ({ activeHomeClient: () => null, activeHomeId: () => 'local' }));
vi.mock('../src/export/runner', () => ({
  keyOf: () => 'export:workspace:w1',
  isCancel: () => false,
  describeError: (e: unknown) => String(e),
  runExport: async () => ({ blob: new Blob(['zip']), name: 'w1.zip', counts: { docs: 2 }, warnings: [] }),
}));

const { start, subscribe, viewOf } = await import('../src/export/controller');
const key = 'export:workspace:w1';
const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

beforeEach(() => {
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:x', revokeObjectURL: () => {} }));
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

test('a finished export lets its ZIP go once no screen shows it, and keeps it while one does', async () => {
  const stop = subscribe(key, () => {});
  await start({ kind: 'workspace', workspaceId: 'w1' } as never, async () => null, { fresh: true });
  expect(viewOf(key).kind).toBe('done');

  // A screen that subscribes again at once (a re-render) keeps "Download again".
  const again = subscribe(key, () => {});
  stop();
  await flush();
  expect(viewOf(key)).toMatchObject({ kind: 'done', name: 'w1.zip' });

  // Leaving Settings: nothing shows it now, and the blob is no longer held.
  again();
  await flush();
  expect(viewOf(key)).toEqual({ kind: 'idle', saved: null });
});

test('an export that finishes while no screen shows it downloads and does not keep its ZIP', async () => {
  const click = vi.mocked(HTMLAnchorElement.prototype.click);
  await start({ kind: 'workspace', workspaceId: 'w1' } as never, async () => null, { fresh: true });
  expect(click).toHaveBeenCalledTimes(1);
  expect(viewOf(key)).toEqual({ kind: 'idle', saved: null });
});

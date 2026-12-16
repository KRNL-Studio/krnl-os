// Export staging lets go of its IndexedDB connection when the database is to be deleted. Signing out deletes it
// (forgetExports) so a stopped export leaves no workspace rows on a shared computer, and an open connection in any
// tab blocks that delete.
import { afterEach, describe, expect, test, vi } from 'vitest';
import { indexedDbStaging } from '../src/export/staging';

type FakeDb = { close: ReturnType<typeof vi.fn>; onversionchange: null | (() => void); transaction: () => unknown };

function fakeIndexedDb() {
  const dbs: FakeDb[] = [];
  const open = vi.fn(() => {
    const db: FakeDb = {
      close: vi.fn(),
      onversionchange: null,
      transaction: () => ({
        objectStore: () => ({
          get: () => {
            const req: { result: unknown; onsuccess?: () => void; onerror?: () => void } = { result: undefined };
            queueMicrotask(() => req.onsuccess?.());
            return req;
          },
        }),
      }),
    };
    dbs.push(db);
    const request: { result: FakeDb; onsuccess?: () => void } = { result: db };
    queueMicrotask(() => request.onsuccess?.());
    return request;
  });
  return { dbs, open };
}

afterEach(() => vi.unstubAllGlobals());

describe('indexedDbStaging', () => {
  test('closes its connection when the database is to be deleted, and opens again when next used', async () => {
    const fake = fakeIndexedDb();
    vi.stubGlobal('indexedDB', { open: fake.open });
    const staging = indexedDbStaging();

    await expect(staging.load('workspace:w1')).resolves.toBeNull();
    expect(fake.dbs).toHaveLength(1);
    expect(fake.dbs[0].onversionchange).toBeTypeOf('function');

    fake.dbs[0].onversionchange!();
    expect(fake.dbs[0].close).toHaveBeenCalledOnce();

    await staging.load('workspace:w1');
    expect(fake.open).toHaveBeenCalledTimes(2);
    expect(fake.dbs[1].close).not.toHaveBeenCalled();
  });
});

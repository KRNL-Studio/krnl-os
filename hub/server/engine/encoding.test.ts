import { expect, test } from 'vitest';
import { api } from '../../convex/_generated/api';
import { setup, signIn } from '../../tests/setup';
import { insertDocuments } from './runtime';

test('bulk encoding preserves special Convex values and rejects invalid nested values and timestamps', async () => {
  const t = setup();
  const owner = await signIn(t, 'Encoding');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Encoding' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Encoding' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Row' }] });
  const by = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const before = {
    number: -0,
    infinity: Infinity,
    nan: NaN,
    integer: 1n << 60n,
    bytes: new Uint8Array([0, 1, 255]).buffer,
    nested: { optional: undefined, array: [true, null, 'text'] },
  };
  const changes = Array.from({ length: 500 }, () => ({
    workspaceId,
    databaseId,
    rowId: ids[0],
    propertyId: 'title',
    before,
    after: null,
    by,
    at: -0,
    batchId: 'encoding',
  }));
  const stored = await t.run(async (ctx) => {
    const added = await insertDocuments('databaseChanges', changes);
    return ctx.db.get('databaseChanges', added[0] as any);
  });
  expect(stored?.before).toEqual({ ...before, nested: { array: [true, null, 'text'] } });
  expect(Object.is(stored?.at, -0)).toBe(true);
  await expect(
    t.run(() => insertDocuments('databaseChanges', [{ ...changes[0], before: { $invalid: true } }])),
  ).rejects.toThrow();
  await expect(
    t.run(() =>
      insertDocuments(
        'databaseChanges',
        changes.map((c) => ({ ...c, _creationTime: Infinity })),
      ),
    ),
  ).rejects.toThrow('Invalid creation time');
});

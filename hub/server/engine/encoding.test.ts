import { expect, test } from 'vitest';
import { api } from '../../convex/_generated/api';
import { setup, signIn } from '../../tests/setup';
import { insertDocuments, topicFor } from './runtime';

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

test('shared history batches validate every varying cell and preserve workspace and row notices', async () => {
  const t = setup();
  const owner = await signIn(t, 'Batch encoding');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Batch encoding' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Batch encoding' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'One' }, { title: 'Two' }],
  });
  const by = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const changes = Array.from({ length: 500 }, (_, i) => ({
    workspaceId,
    databaseId,
    rowId: ids[i % 2],
    propertyId: 'title',
    before: null,
    after: `Quoted tab\tnewline\n${i}`,
    by,
    at: 1,
    batchId: 'shared',
    undoDatabaseId: databaseId,
  }));
  t.notices.length = 0;
  const stored = await t.run(async (ctx) => {
    const added = await insertDocuments('databaseChanges', changes);
    return Promise.all([
      ctx.db.get('databaseChanges', added[0] as any),
      ctx.db.get('databaseChanges', added[499] as any),
    ]);
  });
  expect(stored[0]).toMatchObject(changes[0]);
  expect(stored[1]).toMatchObject(changes[499]);
  await t.withEngine(() => {
    for (const scope of [`ws:${workspaceId}`, `id:${databaseId}`, ...ids.map((id) => `id:${id}`)]) {
      const topic = topicFor(scope, `w${workspaceId}`);
      expect(t.notices.some((notice) => notice.topic === topic && notice.tables.includes('databaseChanges'))).toBe(true);
    }
  });
  const invalid = [...changes];
  invalid[499] = { ...changes[499], by: ids[0] as any };
  await expect(t.run(() => insertDocuments('databaseChanges', invalid))).rejects.toThrow();
  const invalidCell = changes.map((change, i) => ({ ...change, after: i === 499 ? { $invalid: true } : change.after }));
  await expect(t.run(() => insertDocuments('databaseChanges', invalidCell))).rejects.toThrow();
  expect(
    await t.run((ctx) =>
      ctx.db
        .query('databaseChanges')
        .withIndex('by_databaseId_and_batchId', (q) => q.eq('databaseId', databaseId).eq('batchId', 'shared'))
        .collect(),
    ),
  ).toHaveLength(500);
});

// Seen as a side-by-side run that never ended: Postgres refused a 500-row insert after the client had sent the end
// of its data (a serialization failure), and the Postgres client completes a COPY stream only when the COPY succeeds.
test('a large insert that Postgres refuses at its last row fails instead of never answering', async () => {
  const t = setup();
  const owner = await signIn(t, 'Refused');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Refused' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Refused' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Row' }] });
  const refused = t.run(async (ctx) => {
    const { _id, _creationTime, ...row } = (await ctx.db.get('databaseRows', ids[0]))!;
    // 499 new rows, then one whose id is already taken.
    await insertDocuments('databaseRows', [...Array.from({ length: 499 }, () => ({ ...row })), { ...row, _id }]);
  });
  await expect(refused).rejects.toMatchObject({ code: '23505' });
  // The engine still answers, and none of the 499 was kept.
  const again = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'After' }] });
  expect(again.ids).toHaveLength(1);
  const kept = await t.run((ctx) => ctx.db.query('databaseRows').withIndex('by_databaseId', (q) => q.eq('databaseId', databaseId)).collect());
  expect(kept).toHaveLength(2);
}, 30_000);

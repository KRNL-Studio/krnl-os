import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { compileDatabaseView } from '../server/engine/databaseQuery';
import postgres from 'postgres';
import type { Id } from './_generated/dataModel';
import { recordUpload } from '../server/engine/runtime';
import { validateCell, validateProperties } from './lib/databaseValues';
import { propertyTypes, automatic, type Property, type ViewResult } from '../shared/databases';

const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'amount', name: 'Amount', type: 'number', settings: { min: 0 } },
  {
    id: 'status',
    name: 'Status',
    type: 'status',
    settings: {
      options: [
        { id: 'new', name: 'New', color: 'blue', group: 'todo' },
        { id: 'done', name: 'Done', color: 'green', group: 'done' },
      ],
    },
  },
  { id: 'text', name: 'Notes', type: 'text' },
  { id: 'unique', name: 'ID', type: 'unique_id', settings: { prefix: 'LEAD-' } },
];
async function fixture() {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads', properties });
  return { t, owner, workspaceId, databaseId };
}
test('typed rows, nested filters, numeric sorts, groups, aggregates, search and keysets', async () => {
  const { owner, databaseId } = await fixture();
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Acme', amount: 2, status: 'new', text: 'quoted' },
      { title: 'Bee', amount: 10, status: 'done' },
      { title: 'Cat', amount: 20, status: 'new' },
    ],
  });
  const request = {
    filters: {
      op: 'or',
      filters: [
        { propertyId: 'status', op: 'equals', value: 'new' },
        {
          op: 'and',
          filters: [
            { propertyId: 'amount', op: 'gte', value: 10 },
            { propertyId: 'amount', op: 'lt', value: 20 },
          ],
        },
      ],
    },
    sorts: [{ propertyId: 'amount', direction: 'desc' }],
    groupBy: 'status',
    totals: { amount: 'sum' },
    limit: 2,
  };
  const first = await owner.query(api.databases.view, { databaseId, request });
  expect(first.rows.map((r) => r.values.amount)).toEqual([20, 10]);
  expect(first.total).toBe(3);
  expect(first.aggregates.amount).toBe(32);
  expect(first.groups).toHaveLength(2);
  const second = await owner.query(api.databases.view, {
    databaseId,
    request: { ...request, cursor: first.cursor ?? undefined },
  });
  expect(second.rows.map((r: any) => r.values.amount)).toEqual([2]);
  expect(second.cursor).toBeNull();
  expect(
    (await owner.query(api.databases.view, { databaseId, request: { search: 'quot' } })).rows[0].values.unique,
  ).toBe('LEAD-1');
  expect(
    (await owner.query(api.databases.view, { databaseId, request: { search: databaseId.slice(0, 6) } })).total,
  ).toBe(0);
  await expect(
    owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Bad', amount: -1 }] }),
  ).rejects.toThrow();
  await expect(
    owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Bad', unique: 'FORGED' }] }),
  ).rejects.toThrow();
});
test('outsiders, restricted folders, and cross-database row IDs fail closed', async () => {
  const { t, owner, workspaceId, databaseId } = await fixture();
  const stranger = await signIn(t, 'Stranger');
  for (const ref of [api.databases.get, api.databases.view])
    await expect(
      stranger.query(ref, { databaseId, ...(ref === api.databases.view ? { request: {} } : {}) }),
    ).rejects.toThrow();
  expect(await stranger.query(api.databases.list, { workspaceId })).toEqual([]);
  await expect(stranger.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'No' }] })).rejects.toThrow();
  const other = await owner.mutation(api.databases.create, { workspaceId, name: 'Other' });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId: other, rows: [{ title: 'Other' }] });
  await expect(
    owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: { title: 'Stolen' } }] }),
  ).rejects.toThrow();
  expect(await owner.query(api.databases.row, { databaseId, rowId: ids[0] })).toBeNull();
});
test('negative zero remains a numeric value in SQL filters, sorts, totals and manual order', async () => {
  const { owner, databaseId } = await fixture();
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Zero', amount: -0 },
      { title: 'One', amount: 1 },
    ],
  });
  await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: {}, order: -0 }] });
  const page = await owner.query(api.databases.view, {
    databaseId,
    request: {
      filters: { propertyId: 'amount', op: 'equals', value: -0 },
      sorts: [{ propertyId: 'amount', direction: 'asc' }],
      totals: { amount: 'sum' },
    },
  });
  expect(page.total).toBe(1);
  expect(page.aggregates.amount).toBe(0);
  expect(Object.is(page.rows[0].values.amount, -0)).toBe(false);
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).rows[0].order).toBe(0);
});
test('cell history, atomic rollback, key upsert, and batch undo preserve later writes', async () => {
  const { owner, databaseId } = await fixture();
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Acme', amount: 2 }] });
  const upsert = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Acme', amount: 5 }],
    keyProperty: 'title',
  });
  expect(upsert.added).toBe(0);
  const update = await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[0], values: { amount: 7, text: 'Agent quote' } }],
  });
  await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: { amount: 9 } }] });
  const undone = await owner.mutation(api.databases.undo, { databaseId, batchId: update.batchId, undoId: 'undo-1' });
  expect(undone.conflicts).toBe(1);
  expect(undone.restored).toBe(1);
  const row = await owner.query(api.databases.row, { databaseId, rowId: ids[0] });
  expect(row!.values.amount).toBe(9);
  expect(row!.values.text).toBeNull();
  await expect(
    owner.mutation(api.databases.rowsUpdate, {
      databaseId,
      edits: [
        { rowId: ids[0], values: { amount: 100 } },
        { rowId: ids[0], values: { status: 'invalid' } },
      ],
    }),
  ).rejects.toThrow();
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.values.amount).toBe(9);
  expect(
    (await owner.query(api.databases.history, { databaseId, rowId: ids[0] })).page.some(
      (c: any) => c.propertyId === 'amount' && c.before === 5 && c.after === 7,
    ),
  ).toBe(true);
});
test('row history says how many rows each batch touched, so Undo can name what it reverts', async () => {
  const { owner, databaseId } = await fixture();
  const imported = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Acme' }, { title: 'Bee' }, { title: 'Cat' }],
  });
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: imported.ids[0], values: { amount: 4 } }],
  });
  const history = (await owner.query(api.databases.history, { databaseId, rowId: imported.ids[0] })).page;
  const created = history.find((c: any) => c.propertyId === '__created');
  const edited = history.find((c: any) => c.propertyId === 'amount');
  expect(created).toMatchObject({ batchId: imported.batchId, batchRows: 3, batchMore: false });
  expect(edited).toMatchObject({ batchRows: 1, batchMore: false });
});
test('Undo counts and reverts one batch only, and the count follows what is left to revert (KOB-34)', async () => {
  const { owner, databaseId } = await fixture();
  const first = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'A1' }, { title: 'A2' }] });
  const second = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'B1' }, { title: 'B2' }, { title: 'B3' }, { title: 'B4' }],
  });
  // B2 is edited by a later batch, so Undo keeps it.
  await owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: second.ids[1], values: { amount: 3 } }] });
  const created = async (rowId: Id<'databaseRows'>) =>
    (await owner.query(api.databases.history, { databaseId, rowId })).page.find((c: any) => c.propertyId === '__created');
  expect(await created(second.ids[0])).toMatchObject({ batchId: second.batchId, batchRows: 4 });
  expect(await created(first.ids[0])).toMatchObject({ batchId: first.batchId, batchRows: 2 });

  const undone = await owner.mutation(api.databases.undo, { databaseId, batchId: second.batchId, undoId: 'undo-second' });
  expect(undone).toMatchObject({ restored: 3, conflicts: 1, cursor: null });
  const titles = (await owner.query(api.databases.view, { databaseId, request: {} })).rows.map((r: any) => r.values.title);
  expect(titles.sort()).toEqual(['A1', 'A2', 'B2']);
  // The other batch is untouched, and the kept row now says it is the only one left to revert.
  expect(await created(first.ids[0])).toMatchObject({ batchRows: 2 });
  expect(await created(second.ids[1])).toMatchObject({ batchId: second.batchId, batchRows: 1 });
});
test('all Phase 1 types validate and untrusted SQL inputs remain parameters', () => {
  expect(propertyTypes.slice(0, 18)).toHaveLength(18);
  const values: Record<string, unknown> = {
    title: 'Name',
    text: 'A [link](https://example.com)',
    number: 10,
    select: 'yes',
    multi_select: ['yes'],
    status: 'yes',
    date: { start: '2026-10-08', end: '2026-10-09', timeZone: 'Asia/Kolkata' },
    person: ['member'],
    checkbox: true,
    url: 'https://example.com',
    email: 'a@b.com',
    phone: '+91 1234567890',
    files: ['storage'],
  };
  for (const type of propertyTypes.slice(0, 18).filter((t) => !automatic(t)))
    expect(() =>
      validateCell(
        { id: type, name: type, type, settings: { options: [{ id: 'yes', name: 'Yes', color: 'blue' }] } },
        values[type],
      ),
    ).not.toThrow();
  expect(() =>
    validateProperties([{ id: "x');drop table atlas.documents;--", name: 'Title', type: 'title' }]),
  ).toThrow();
  const attack = "'); drop table atlas.documents; --";
  const sql = compileDatabaseView(
    'db',
    properties,
    { filters: { propertyId: 'title', op: 'contains', value: attack } },
    'atlas.documents',
  );
  expect(sql.text).not.toContain(attack);
  expect(sql.values).toContain(attack);
  expect(() =>
    compileDatabaseView(
      'db',
      properties,
      { filters: { propertyId: attack, op: 'equals', value: 'x' } },
      'atlas.documents',
    ),
  ).toThrow();
});

test('project folder restrictions apply to every database path', async () => {
  const { t, owner, workspaceId } = await fixture();
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const guest = await signIn(t, 'Guest');
  await guest.mutation(api.rooms.enter, { code: display });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Restricted' });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    projectId,
    folderId,
    name: 'Private leads',
  });
  expect(await guest.query(api.databases.list, { workspaceId, projectId })).toEqual([]);
  await expect(guest.query(api.databases.view, { databaseId, request: {} })).rejects.toThrow();
  await expect(
    guest.mutation(api.databases.saveView, { databaseId, name: 'Leak', type: 'table', config: {} }),
  ).rejects.toThrow();
  await expect(
    guest.mutation(api.databases.create, { workspaceId, projectId, folderId, name: 'Cannot create' }),
  ).rejects.toThrow();
});
test('missing values page consistently in both directions and concurrent cell edits merge', async () => {
  const { owner, databaseId } = await fixture();
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Missing' }, { title: 'Low', amount: 2 }, { title: 'High', amount: 9 }],
  });
  for (const direction of ['asc', 'desc']) {
    let cursor: string | null = null;
    const amounts: unknown[] = [];
    do {
      const page: ViewResult = await owner.query(api.databases.view, {
        databaseId,
        request: { sorts: [{ propertyId: 'amount', direction }], limit: 1, cursor },
      });
      amounts.push(page.rows[0].values.amount ?? null);
      cursor = page.cursor;
    } while (cursor);
    expect(amounts).toEqual(direction === 'asc' ? [null, 2, 9] : [null, 9, 2]);
  }
  await Promise.all([
    owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[1], values: { amount: 4 } }] }),
    owner.mutation(api.databases.rowsUpdate, {
      databaseId,
      edits: [{ rowId: ids[1], values: { text: 'Concurrent' } }],
    }),
  ]);
  const row = await owner.query(api.databases.row, { databaseId, rowId: ids[1] });
  expect(row!.values.amount).toBe(4);
  expect(row!.values.text).toBe('Concurrent');
});

test('conversion stages values, blocks conflicting edits, keeps history, and cleans removed view properties', async () => {
  const { owner, databaseId } = await fixture();
  const converted = { id: 'text', name: 'Notes', type: 'number' as const };
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: Array.from({ length: 101 }, (_, i) => ({ title: `Lead ${i}`, text: i === 100 ? 'Cannot convert' : `${i}` })),
  });
  const first = await owner.mutation(api.databases.convertProperty, {
    databaseId,
    property: converted,
    batchId: 'convert-1',
  });
  expect(first.cursor).toBeTruthy();
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.values.text).toBe('0');
  await expect(
    owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: { text: 'No' } }] }),
  ).rejects.toThrow('converted');
  const final = await owner.mutation(api.databases.convertProperty, {
    databaseId,
    property: converted,
    batchId: 'convert-1',
    cursor: first.cursor ?? undefined,
  });
  expect(final.cursor).toBeNull();
  expect(final.cleared).toBe(1);
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.values.text).toBe(0);
  expect(
    (await owner.query(api.databases.history, { databaseId, rowId: ids[100] })).page.some(
      (c: any) => c.before === 'Cannot convert' && c.after === null,
    ),
  ).toBe(true);
  const viewId = await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Numbers',
    type: 'table',
    config: { filters: { propertyId: 'text', op: 'gt', value: 10 }, totals: { text: 'sum' } },
  });
  await owner.mutation(api.databases.properties, { databaseId, properties: properties.filter((p) => p.id !== 'text') });
  const data = await owner.query(api.databases.open, { databaseId });
  expect(data.views.find((v: any) => v._id === viewId)!.config.totals).toEqual({});
});
test('opening cursor can continue through the regular view query', async () => {
  const { owner, databaseId } = await fixture();
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: Array.from({ length: 101 }, (_, i) => ({ title: `Lead ${i}` })),
  });
  const open = await owner.query(api.databases.open, { databaseId });
  expect(open.initial.rows).toHaveLength(100);
  const next = await owner.query(api.databases.view, {
    databaseId,
    request: { ...open.request, cursor: open.initial.cursor },
  });
  expect(next.rows).toHaveLength(1);
});

test('row attachment pages are lazy, idempotent, scoped, and follow row archival', async () => {
  const { t, owner, databaseId } = await fixture();
  const stranger = await signIn(t, 'Stranger');
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Acme' }] });
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.pageId).toBeUndefined();
  await expect(stranger.mutation(api.databases.ensurePage, { databaseId, rowId: ids[0] })).rejects.toThrow();
  const [a, b] = await Promise.all(
    [1, 2].map(() => owner.mutation(api.databases.ensurePage, { databaseId, rowId: ids[0] })),
  );
  expect(a).toBe(b);
  expect(await stranger.query(api.docs.get, { docId: a })).toBeNull();
  expect((await owner.query(api.docs.get, { docId: a }))!.doc.title).toBe('Acme');
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[0], values: { title: 'Acme Ltd' } }],
  });
  expect((await owner.query(api.docs.get, { docId: a }))!.doc.title).toBe('Acme Ltd');
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: ids[0], values: {}, archived: true }],
  });
  await expect(owner.query(api.prosemirror.getSnapshot, { id: a })).rejects.toThrow('row page');
});

test('calendar paging includes date ranges that overlap the viewport and rejects unsafe property paths', async () => {
  const { owner, databaseId } = await fixture();
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [...properties, { id: 'date', name: 'Date', type: 'date' }],
  });
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Overlap', date: { start: '2026-09-29', end: '2026-10-02' } },
      { title: 'Outside', date: { start: '2026-10-10' } },
      { title: 'Undated' },
    ],
  });
  const request = { dateRange: { propertyId: 'date', start: '2026-10-01', end: '2026-10-07' } };
  const page = await owner.query(api.databases.view, { databaseId, request });
  expect(page.rows.map((r: any) => r.values.title)).toEqual(['Overlap']);
  await expect(
    owner.query(api.databases.view, {
      databaseId,
      request: { dateRange: { ...request.dateRange, propertyId: "date'); delete from documents;--" } },
    }),
  ).rejects.toThrow();
});

test('batched imports roll back invalid rows, merge repeated keys and retain per-cell undo history', async () => {
  const { owner, databaseId } = await fixture();
  await expect(
    owner.mutation(api.databases.rowsAdd, {
      databaseId,
      rows: Array.from({ length: 500 }, (_, i) => ({ title: `Lead ${i}`, amount: i === 499 ? -1 : i })),
    }),
  ).rejects.toThrow();
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(0);
  const imported = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    keyProperty: 'title',
    rows: [
      { title: 'Acme', amount: 1 },
      { title: 'Acme', amount: 2 },
      { title: 'Bee', amount: 3 },
    ],
  });
  expect(imported.added).toBe(2);
  expect(imported.updated).toBe(1);
  expect(imported.ids[0]).toBe(imported.ids[1]);
  expect((await owner.query(api.databases.row, { databaseId, rowId: imported.ids[0] }))!.values.amount).toBe(2);
  const repeated = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    keyProperty: 'title',
    rows: [
      { title: 'Acme', amount: 5 },
      { title: 'Bee', amount: 6 },
    ],
  });
  expect(repeated.added).toBe(0);
  await owner.mutation(api.databases.undo, { databaseId, batchId: repeated.batchId, undoId: 'undo-import' });
  expect((await owner.query(api.databases.row, { databaseId, rowId: imported.ids[0] }))!.values.amount).toBe(2);
});

test('bulk creations record one event and later cell history preserves escaped text and atomic rollback', async () => {
  const { t, owner, workspaceId, databaseId } = await fixture();
  const { addFor } = await import('./databases');
  const me = (await owner.query(api.members.list, { workspaceId }))[0].member;
  const text = 'A tab\tand newline\nwith \\ and "quotes" ₹';
  await expect(
    t.run(async (ctx) => {
      await addFor(
        ctx,
        me,
        databaseId,
        Array.from({ length: 500 }, (_, i) => ({ title: `Lead ${i}`, text, amount: i })),
      );
      throw new Error('Rollback after COPY');
    }),
  ).rejects.toThrow('Rollback after COPY');
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).total).toBe(0);
  const added = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: Array.from({ length: 500 }, (_, i) => ({ title: `Lead ${i}`, text, amount: i })),
  });
  const history = await owner.query(api.databases.history, { databaseId, rowId: added.ids[0] });
  expect(history.page).toHaveLength(1);
  expect(history.page[0]).toMatchObject({ propertyId: '__created', kind: 'created', batchId: added.batchId });
  expect((await owner.query(api.databases.row, { databaseId, rowId: added.ids[0] }))!.values.text).toBe(text);
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: added.ids[0], values: { text: 'Changed' } }],
  });
  expect((await owner.query(api.databases.history, { databaseId, rowId: added.ids[0] })).page[0]).toMatchObject({
    propertyId: 'text',
    before: text,
    after: 'Changed',
  });
});

test('mixed import undo batches creations, restores only changed upsert cells and protects later writes', async () => {
  const { t, owner, databaseId } = await fixture();
  const existing = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Existing', amount: 1, text: 'Same' }],
  });
  const imported = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    keyProperty: 'title',
    rows: [
      { title: 'Existing', amount: 2, text: 'Same' },
      { title: 'Fresh', amount: 3 },
      { title: 'Fresh', amount: 4 },
      { title: 'Keep later', amount: 5 },
    ],
  });
  expect(
    (await owner.query(api.databases.history, { databaseId, rowId: existing.ids[0] })).page.filter(
      (c) => c.batchId === imported.batchId,
    ),
  ).toMatchObject([{ propertyId: 'amount', before: 1, after: 2 }]);
  expect((await owner.query(api.databases.history, { databaseId, rowId: imported.ids[1] })).page).toHaveLength(1);
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId: imported.ids[3], values: { text: 'Later write' } }],
  });
  const result = await owner.mutation(api.databases.undo, {
    databaseId,
    batchId: imported.batchId,
    undoId: 'mixed undo',
  });
  expect(result).toMatchObject({ restored: 2, conflicts: 1, cursor: null });
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(2);
  expect((await owner.query(api.databases.row, { databaseId, rowId: existing.ids[0] }))!.values.amount).toBe(1);
  expect(await t.run((ctx) => ctx.db.get('databaseRows', imported.ids[1]))).toMatchObject({
    archived: true,
    values: { amount: 4 },
  });
  expect(await t.run((ctx) => ctx.db.get('databaseRows', imported.ids[3]))).toMatchObject({
    archived: false,
    values: { text: 'Later write' },
  });
  const repeated = await owner.mutation(api.databases.undo, {
    databaseId,
    batchId: imported.batchId,
    undoId: 'mixed undo again',
  });
  expect(repeated.restored).toBe(0);
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(2);
});

test('creation undo handles more than one history page and still reads legacy per-cell creations', async () => {
  const { t, owner, databaseId } = await fixture();
  const batchId = 'large creation batch';
  for (let offset = 0; offset < 1000; offset += 500)
    await owner.mutation(api.databases.rowsAdd, {
      databaseId,
      batchId,
      rows: Array.from({ length: 500 }, (_, i) => ({ title: `Row ${offset + i}`, amount: i })),
    });
  const result = await owner.mutation(api.databases.undo, { databaseId, batchId, undoId: 'large undo' });
  expect(result).toEqual({ cursor: null, restored: 1000, conflicts: 0 });
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(0);
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).total).toBe(0);
  const legacy = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Legacy', amount: 7 }] });
  await t.run(async (ctx) => {
    const creation = await ctx.db
      .query('databaseChanges')
      .withIndex('by_rowId', (q) => q.eq('rowId', legacy.ids[0]))
      .first();
    await ctx.db.patch('databaseChanges', creation!._id, { kind: undefined, undoDatabaseId: undefined });
    const { _id, _creationTime, ...fields } = creation!;
    void _id;
    void _creationTime;
    await ctx.db.insert('databaseChanges', {
      ...fields,
      kind: undefined,
      undoDatabaseId: undefined,
      propertyId: 'amount',
      before: null,
      after: 7,
    });
  });
  const history = await owner.query(api.databases.history, { databaseId, rowId: legacy.ids[0] });
  expect(history.page).toHaveLength(2);
  expect(history.page.some((c) => c.propertyId === 'amount' && c.after === 7)).toBe(true);
  await owner.mutation(api.databases.undo, { databaseId, batchId: legacy.batchId, undoId: 'legacy undo' });
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(0);
});

test('creation undo keeps page, hierarchy and incoming relation side effects', async () => {
  const { t, owner, workspaceId, databaseId } = await fixture();
  const added = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Page' }, { title: 'Parent' }, { title: 'Child' }, { title: 'Target' }],
  });
  const pageId = await owner.mutation(api.databases.ensurePage, { databaseId, rowId: added.ids[0] });
  const me = (await owner.query(api.members.list, { workspaceId }))[0].member;
  const { setParentFor } = await import('./databaseSubitems');
  await t.run((ctx) => setParentFor(ctx, me, databaseId, added.ids[2], added.ids[1], added.batchId));
  const linkedId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Links',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'target', name: 'Target', type: 'relation', settings: { relation: { databaseId, twoWay: false } } },
      {
        id: 'count',
        name: 'Count',
        type: 'rollup',
        settings: { rollup: { relationId: 'target', operation: 'count' } },
      },
    ],
  });
  const source = await owner.mutation(api.databases.rowsAdd, {
    databaseId: linkedId,
    rows: [{ title: 'Source', target: [added.ids[3]] }],
  });
  await owner.mutation(api.databases.saveView, {
    databaseId: linkedId,
    name: 'Count',
    type: 'table',
    config: { sorts: [{ propertyId: 'count', direction: 'asc' }] },
  });
  const result = await owner.mutation(api.databases.undo, {
    databaseId,
    batchId: added.batchId,
    undoId: 'complex creation undo',
  });
  expect(result.conflicts).toBe(0);
  expect((await owner.query(api.databases.get, { databaseId })).database.rowCount).toBe(0);
  expect(await t.run((ctx) => ctx.db.get('docs', pageId))).toMatchObject({ archived: true });
  expect((await owner.query(api.databases.row, { databaseId: linkedId, rowId: source.ids[0] }))!.values).toMatchObject({
    target: [],
    count: 0,
  });
  expect(
    (
      await owner.query(api.databases.view, {
        databaseId: linkedId,
        request: { filters: { propertyId: 'count', op: 'equals', value: 0 } },
      })
    ).total,
  ).toBe(1);
});
test('undoing an early edit conflicts with a later edit that returned the cell to the same value', async () => {
  const { owner, databaseId } = await fixture();
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Cell', amount: 0 }] });
  const edit = (amount: number) =>
    owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: { amount } }] });
  const first = await edit(1);
  await edit(2);
  await edit(1);
  const undone = await owner.mutation(api.databases.undo, { databaseId, batchId: first.batchId, undoId: 'undo-aba' });
  expect(undone).toMatchObject({ conflicts: 1, restored: 0 });
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.values.amount).toBe(1);
});
test('an undone later edit does not block undoing the earlier one', async () => {
  const { owner, databaseId } = await fixture();
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Cell', amount: 0 }] });
  const edit = (amount: number) =>
    owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId: ids[0], values: { amount } }] });
  const first = await edit(1);
  const second = await edit(2);
  await owner.mutation(api.databases.undo, { databaseId, batchId: second.batchId, undoId: 'undo-second' });
  const undone = await owner.mutation(api.databases.undo, { databaseId, batchId: first.batchId, undoId: 'undo-first' });
  expect(undone).toMatchObject({ conflicts: 0, restored: 1 });
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.values.amount).toBe(0);
});
test('undoing a row import leaves rows that gained a comment, a page edit or nothing else alone', async () => {
  const { owner, databaseId } = await fixture();
  const commented = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Commented' }] });
  await owner.mutation(api.databasePages.comment, { databaseId, rowId: commented.ids[0], body: 'Follow up' });
  const undoneComment = await owner.mutation(api.databases.undo, {
    databaseId,
    batchId: commented.batchId,
    undoId: 'undo-commented',
  });
  expect(undoneComment).toMatchObject({ conflicts: 1, restored: 0 });
  const edited = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Edited page' }] });
  const pageId = await owner.mutation(api.databases.ensurePage, { databaseId, rowId: edited.ids[0] });
  const { revision } = (await owner.query(api.docs.get, { docId: pageId }))!.doc as { revision: number };
  await owner.action(api.docs.write, { docId: pageId, markdown: 'Written after import', expectedRevision: revision });
  const undoneEdit = await owner.mutation(api.databases.undo, {
    databaseId,
    batchId: edited.batchId,
    undoId: 'undo-edited',
  });
  expect(undoneEdit).toMatchObject({ conflicts: 1, restored: 0 });
  const plain = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Plain page' }] });
  await owner.mutation(api.databases.ensurePage, { databaseId, rowId: plain.ids[0] });
  const undonePlain = await owner.mutation(api.databases.undo, {
    databaseId,
    batchId: plain.batchId,
    undoId: 'undo-plain',
  });
  expect(undonePlain).toMatchObject({ conflicts: 0, restored: 1 });
});
test('converting text to a person clears values that are not workspace members', async () => {
  const { owner, databaseId } = await fixture();
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [...properties, { id: 'owner', name: 'Owner', type: 'text' }],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Assigned', owner: 'not-a-member' }],
  });
  const converted = await owner.mutation(api.databases.convertProperty, {
    databaseId,
    property: { id: 'owner', name: 'Owner', type: 'person' },
    batchId: 'convert-owner',
  });
  expect(converted).toMatchObject({ cursor: null, cleared: 1 });
  expect((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.values.owner).toBeNull();
});

test('removing an option clears it from rows and stored formulas, and keeps a multi-select’s other options', async () => {
  const { owner, databaseId } = await fixture();
  const withTags: Property[] = [
    ...properties,
    {
      id: 'tags',
      name: 'Tags',
      type: 'multi_select',
      settings: { options: [{ id: 'design', name: 'Design', color: 'blue' }, { id: 'ops', name: 'Ops', color: 'green' }] },
    },
    { id: 'label', name: 'Label', type: 'formula', settings: { formula: { expression: 'format(prop("Status")) + "!"', resultType: 'text' } } },
  ];
  await owner.mutation(api.databases.properties, { databaseId, properties: withTags });
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'A', status: 'new', tags: ['design', 'ops'] },
      { title: 'B', status: 'done', tags: ['ops'] },
      { title: 'C', status: 'new', tags: [] },
    ],
  });
  await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'By label',
    type: 'table',
    config: { sorts: [{ propertyId: 'label', direction: 'asc' }] },
  });
  expect(await owner.query(api.databases.optionUsage, { databaseId, propertyId: 'status' })).toEqual({ new: 2, done: 1 });
  expect(await owner.query(api.databases.optionUsage, { databaseId, propertyId: 'tags' })).toEqual({ design: 1, ops: 2 });

  const trimmed = withTags.map((p) =>
    p.id === 'status' || p.id === 'tags'
      ? { ...p, settings: { options: p.settings!.options!.filter((o) => o.id !== (p.id === 'status' ? 'new' : 'design')) } }
      : p,
  );
  await owner.mutation(api.databases.properties, { databaseId, properties: trimmed });
  const rows = (
    await owner.query(api.databases.view, { databaseId, request: { sorts: [{ propertyId: 'title', direction: 'asc' }] } })
  ).rows;
  expect(rows.map((row) => [row.values.status, row.values.tags])).toEqual([
    [null, ['ops']],
    ['done', ['ops']],
    [null, []],
  ]);
  // The stored formula is recomputed from the cleared cell, so it no longer shows the removed name.
  expect(rows.map((row) => row.values.label)).toEqual(['!', 'Done!', '!']);
  expect(await owner.query(api.databases.optionUsage, { databaseId, propertyId: 'status' })).toEqual({ done: 1 });
  expect(await owner.query(api.databases.optionUsage, { databaseId, propertyId: 'tags' })).toEqual({ ops: 2 });
});

test('removing an option that many rows use clears every row, across pages', async () => {
  const { owner, databaseId } = await fixture();
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: Array.from({ length: 250 }, (_, i) => ({ title: `Row ${i}`, status: 'new' })),
  });
  const trimmed = properties.map((p) =>
    p.id === 'status' ? { ...p, settings: { options: p.settings!.options!.filter((o) => o.id !== 'new') } } : p,
  );
  await owner.mutation(api.databases.properties, { databaseId, properties: trimmed });
  expect(await owner.query(api.databases.optionUsage, { databaseId, propertyId: 'status' })).toEqual({});
  const page = await owner.query(api.databases.view, { databaseId, request: { limit: 500 } });
  expect(page.total).toBe(250);
  expect(page.rows.every((row) => row.values.status === null)).toBe(true);
});

test('group metadata stops at 200 groups and 200 characters, and small groupings are complete', async () => {
  const { owner, databaseId } = await fixture();
  // 210 distinct long values differ inside their first 200 characters, plus one popular value.
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      ...Array.from({ length: 210 }, (_, i) => ({ title: `Long ${i}`, text: `${i}`.padEnd(1000, 'x') })),
      ...Array.from({ length: 5 }, (_, i) => ({ title: `Popular ${i}`, text: 'popular' })),
    ],
  });
  const page = await owner.query(api.databases.view, {
    databaseId,
    request: { groupBy: 'text', limit: 5, sorts: [{ propertyId: 'title', direction: 'asc' }] },
  });
  expect(page.groupsTruncated).toBe(true);
  expect(page.groupsTotal).toBe(211);
  expect(page.groups).toHaveLength(200);
  expect(page.groups[0]).toEqual({ value: 'popular', count: 5 });
  expect(page.groups.every((g) => (g.value as string).length <= 200)).toBe(true);
  // Rows are still whole, with their full values, and the page keeps its limit.
  expect(page.rows).toHaveLength(5);
  expect(page.rows[0].values.text).toBe('0'.padEnd(1000, 'x'));
  expect(page.total).toBe(215);

  const statuses = await owner.query(api.databases.view, { databaseId, request: { groupBy: 'status' } });
  expect(statuses.groupsTruncated).toBe(false);
  expect(statuses.groupsTotal).toBe(statuses.groups.length);
});

test('automatic properties added after rows exist fill those rows, and a prefix change rewrites Unique ID', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Automatic',
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'First' }, { title: 'Second' }] });
  const automatic = (prefix: string): Property[] => [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'made', name: 'Created', type: 'created_time' },
    { id: 'by', name: 'Created by', type: 'created_by' },
    { id: 'edited', name: 'Edited', type: 'edited_time' },
    { id: 'editor', name: 'Edited by', type: 'edited_by' },
    { id: 'uid', name: 'ID', type: 'unique_id', settings: { prefix } },
  ];
  await owner.mutation(api.databases.properties, { databaseId, properties: automatic('TASK-') });
  const { memberId } = (await owner.query(api.databases.get, { databaseId })) as { memberId: string };
  const sorted = [{ propertyId: 'uid', direction: 'asc' as const }];
  const rows = (await owner.query(api.databases.view, { databaseId, request: { sorts: sorted } })).rows;
  expect(rows.map((row) => row.values.uid)).toEqual(['TASK-1', 'TASK-2']);
  for (const row of rows) {
    expect(row.values.made).toBe(row._creationTime);
    expect(row.values.by).toBe(memberId);
    expect(row.values.edited).toBe(row.editedAt);
    expect(row.values.editor).toBe(memberId);
  }
  // Filters and sorts on the new values see them, not blanks.
  const found = await owner.query(api.databases.view, {
    databaseId,
    request: { filters: { propertyId: 'uid', op: 'equals', value: 'TASK-2' } },
  });
  expect(found.rows.map((row) => row.values.title)).toEqual(['Second']);

  await owner.mutation(api.databases.properties, { databaseId, properties: automatic('JOB-') });
  const renamed = await owner.query(api.databases.view, { databaseId, request: { sorts: sorted } });
  expect(renamed.rows.map((row) => row.values.uid)).toEqual(['JOB-1', 'JOB-2']);
});

test('concurrent file uploads to one row both survive, and a file from another row page is refused', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Atlas' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Files',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'docs', name: 'Docs', type: 'files' },
    ],
  });
  const { ids } = await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Row' }, { title: 'Other' }] });
  const pageId = await owner.mutation(api.databases.ensurePage, { databaseId, rowId: ids[0] });
  const otherPage = await owner.mutation(api.databases.ensurePage, { databaseId, rowId: ids[1] });
  const memberId = (await owner.query(api.members.list, { workspaceId }))[0].member._id;
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { onnotice: () => {} });
  try {
    const attach = async (name: string, docId: Id<'docs'>) => {
      await sql`insert into ${sql(t.schema)}.files(id, content, content_type, size) values (${name}, ${Buffer.from('img')}, 'image/png', 3)`;
      return t.run(async (ctx) => {
        const storageId = (await recordUpload({ path: name, store: 'postgres', key: name, workspaceId, owner: 'unused-owner', size: 3, sha256: 'test', contentType: 'image/png' })) as Id<'_storage'>;
        await ctx.db.insert('docMedia', {
          workspaceId,
          docId,
          storageId,
          name,
          size: 3,
          contentType: 'image/png',
          createdBy: memberId,
        });
        return storageId;
      });
    };
    const first = await attach('append-a', pageId);
    const second = await attach('append-b', pageId);
    const elsewhere = await attach('append-c', otherPage);
    const append = (storageIds: string[]) =>
      owner.mutation(api.databases.appendFiles, { databaseId, rowId: ids[0], propertyId: 'docs', storageIds });
    // Two sessions each add a file from a value they read before the other finished.
    await Promise.all([append([first]), append([second])]);
    const docs = async () => ((await owner.query(api.databases.row, { databaseId, rowId: ids[0] }))!.values.docs as string[]);
    expect((await docs()).sort()).toEqual([first, second].sort());
    // Adding a file that is already there keeps one copy.
    await append([first]);
    expect(await docs()).toHaveLength(2);
    await expect(append([elsewhere])).rejects.toThrow('Attach files to this row page first');
    expect(await docs()).toHaveLength(2);
  } finally {
    await sql.end();
  }
});


async function scopedImport(
  w: Awaited<ReturnType<typeof fixture>>,
  databaseId: Id<'databases'>,
  records: string[][],
  columns: string[],
  keyProperty?: string,
) {
  const importId = await w.owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId: 'shared-import',
    total: records.length,
    columns,
    newProperties: [],
    ...(keyProperty ? { keyProperty } : {}),
  });
  await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records });
  await w.owner.mutation(api.databaseImports.run, { importId });
  await w.t.finishAllScheduledFunctions(() => {});
  expect(await w.owner.query(api.databaseImports.get, { importId })).toMatchObject({ status: 'done' });
  return importId;
}
test('scoped import Undo restores reciprocal relations and row pages without tagging derived history', async () => {
  const w = await fixture();
  const { owner, databaseId, workspaceId } = w;
  const target = await owner.mutation(api.databases.create, { workspaceId, name: 'Targets' });
  const targets = await owner.mutation(api.databases.rowsAdd, {
    databaseId: target,
    rows: [{ title: 'Acme' }, { title: 'Bee' }],
  });
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId: target } } },
    ],
  });
  const paired = (await owner.query(api.databases.get, { databaseId })).database.properties.find(
    (p) => p.id === 'company',
  )!.settings!.relation!.pairedPropertyId!;
  await scopedImport(w, databaseId, [['Earlier', 'Bee']], ['title', 'company']);
  const importId = await scopedImport(w, databaseId, [['Later', 'Acme']], ['title', 'company']);
  const rows = (await owner.query(api.databases.view, { databaseId, request: {} })).rows;
  const earlier = rows.find((r) => r.values.title === 'Earlier')!;
  const later = rows.find((r) => r.values.title === 'Later')!;
  const pageId = await owner.mutation(api.databases.ensurePage, { databaseId, rowId: later._id as Id<'databaseRows'> });
  const group = await w.t.run(async (ctx) => (await ctx.db.get('databaseImports', importId))!.importGroup);
  const history = await owner.query(api.databases.history, { databaseId, rowId: later._id as Id<'databaseRows'> });
  expect(history.page.filter((c: any) => c.importGroup === group)).toHaveLength(1);
  const derived = await owner.query(api.databases.history, { databaseId: target, rowId: targets.ids[0] });
  expect(derived.page.some((c: any) => c.derived)).toBe(true);
  expect(derived.page.every((c: any) => c.importGroup === undefined)).toBe(true);
  expect(
    await owner.mutation(api.databases.undo, { databaseId, batchId: 'shared-import', undoId: 'undo', importId }),
  ).toMatchObject({ restored: 1, conflicts: 0 });
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).rows.map((r) => r._id)).toEqual([
    earlier._id,
  ]);
  expect(await w.t.run((ctx) => ctx.db.get('docs', pageId))).toMatchObject({ archived: true });
  expect((await owner.query(api.databases.row, { databaseId: target, rowId: targets.ids[0] }))!.values[paired]).toEqual(
    [],
  );
  expect((await owner.query(api.databases.row, { databaseId: target, rowId: targets.ids[1] }))!.values[paired]).toEqual(
    [earlier._id],
  );
});
test('scoped import upsert Undo refreshes stored related rollups and preserves the existing row', async () => {
  const w = await fixture();
  const { owner, databaseId, workspaceId } = w;
  const invoices = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'One', amount: 2 },
      { title: 'Two', amount: 4 },
    ],
  });
  const company = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Companies',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'invoices', name: 'Invoices', type: 'relation', settings: { relation: { databaseId } } },
      {
        id: 'total',
        name: 'Total',
        type: 'rollup',
        settings: { rollup: { relationId: 'invoices', propertyId: 'amount', operation: 'sum' } },
      },
    ],
  });
  const row = (
    await owner.mutation(api.databases.rowsAdd, {
      databaseId: company,
      rows: [{ title: 'Acme', invoices: invoices.ids }],
    })
  ).ids[0];
  await owner.mutation(api.databases.saveView, {
    databaseId: company,
    name: 'Totals',
    type: 'table',
    config: { sorts: [{ propertyId: 'total', direction: 'desc' }] },
  });
  const total = () => w.t.run(async (ctx) => (await ctx.db.get('databaseRows', row))!.values.total);
  expect(await total()).toBe(6);
  const importId = await scopedImport(w, databaseId, [['One', '10']], ['title', 'amount'], 'title');
  expect(await total()).toBe(14);
  expect(
    await owner.mutation(api.databases.undo, { databaseId, batchId: 'shared-import', undoId: 'undo', importId }),
  ).toMatchObject({ restored: 1, conflicts: 0 });
  expect(await total()).toBe(6);
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).rows).toHaveLength(2);
});

async function derivedImportFixture(self: boolean) {
  const w = await fixture();
  const target = self
    ? w.databaseId
    : await w.owner.mutation(api.databases.create, { workspaceId: w.workspaceId, name: 'Targets' });
  await w.owner.mutation(api.databases.properties, {
    databaseId: w.databaseId,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId: target } } },
    ],
  });
  const ordinary = (
    await w.owner.mutation(api.databases.rowsAdd, { databaseId: w.databaseId, rows: [{ title: 'Ordinary' }] })
  ).ids[0];
  const importId = await scopedImport(w, target, [['Candidate']], ['title']);
  const candidate = (await w.owner.query(api.databases.view, { databaseId: target, request: {} })).rows.find(
    (r) => r.values.title === 'Candidate',
  )!._id as Id<'databaseRows'>;
  return { ...w, target, ordinary, importId, candidate };
}
test.each([false, true])(
  'scoped Undo refuses identities that would hide later self-relation work, import=%s',
  async (laterImport) => {
    const w = await derivedImportFixture(true);
    let undoId = 'used-undo';
    if (laterImport) {
      await scopedImport(w, w.databaseId, [['Later import', 'Candidate']], ['title', 'company']);
      undoId = 'shared-import';
    } else
      await w.owner.mutation(api.databases.rowsUpdate, {
        databaseId: w.databaseId,
        batchId: undoId,
        edits: [{ rowId: w.ordinary, values: { company: [w.candidate] } }],
      });
    const args = { databaseId: w.databaseId, batchId: 'shared-import', importId: w.importId, undoId };
    const before = await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} });
    await expect(w.owner.mutation(api.databases.undo, args)).rejects.toThrow(/Choose a new Undo ID/);
    expect(await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).toEqual(before);
    expect(await w.owner.mutation(api.databases.undo, { ...args, undoId: 'fresh-undo' })).toMatchObject({
      restored: 0,
      conflicts: 1,
    });
    expect(await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).toEqual(before);
  },
);
test('scoped Undo counts foreign derived work even when it uses the Undo ID', async () => {
  const w = await derivedImportFixture(false);
  await w.owner.mutation(api.databases.rowsUpdate, {
    databaseId: w.databaseId,
    batchId: 'used-undo',
    edits: [{ rowId: w.ordinary, values: { company: [w.candidate] } }],
  });
  const before = await w.owner.query(api.databases.view, { databaseId: w.target, request: {} });
  expect(
    await w.owner.mutation(api.databases.undo, {
      databaseId: w.target,
      batchId: 'shared-import',
      importId: w.importId,
      undoId: 'used-undo',
    }),
  ).toMatchObject({ restored: 0, conflicts: 1 });
  expect(await w.owner.query(api.databases.view, { databaseId: w.target, request: {} })).toEqual(before);
});

test('scoped relation Undo continues across history pages and preserves existing future history', async () => {
  const w = await fixture();
  const { owner, databaseId } = w;
  const targets = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Acme' }, { title: 'Bee' }],
  });
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId } } },
    ],
  });
  const paired = (await owner.query(api.databases.get, { databaseId })).database.properties.find(
    (p) => p.id === 'company',
  )!.settings!.relation!.pairedPropertyId!;
  await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    batchId: 'shared-import',
    rows: Array.from({ length: 500 }, (_, i) => ({ title: `Ordinary ${i}` })),
  });
  const importId = await scopedImport(w, databaseId, [['Imported', 'Acme']], ['title', 'company']);
  const preserved = await w.t.run(async (ctx) => {
    const db = (await ctx.db.get('databases', databaseId))!;
    return await ctx.db.insert('databaseChanges', {
      workspaceId: w.workspaceId,
      databaseId,
      undoDatabaseId: databaseId,
      rowId: targets.ids[1],
      propertyId: paired,
      before: [],
      after: [],
      by: db.createdBy,
      at: Date.now(),
      batchId: 'helper-undo',
      derived: true,
    });
  });
  const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL!, { onnotice: () => {} });
  try {
    await sql`update ${sql(w.t.schema)}.documents set creation_time=${Date.now() + 1_000_000} where id=${preserved}`;
  } finally {
    await sql.end();
  }
  const original = await w.t.run((ctx) => ctx.db.get('databaseChanges', preserved));
  const first = await owner.mutation(api.databases.undo, {
    databaseId,
    batchId: 'shared-import',
    undoId: 'helper-undo',
    importId,
  });
  expect(first).toMatchObject({ restored: 1, conflicts: 0 });
  expect(first.cursor).toEqual(expect.any(String));
  expect(
    await owner.mutation(api.databases.undo, {
      databaseId,
      batchId: 'shared-import',
      undoId: 'helper-undo',
      importId,
      cursor: first.cursor!,
    }),
  ).toEqual({ restored: 0, conflicts: 0, cursor: null });
  expect((await owner.query(api.databases.view, { databaseId, request: {} })).total).toBe(502);
  expect(await w.t.run((ctx) => ctx.db.get('databaseChanges', preserved))).toEqual(original);
  const history = await owner.query(api.databases.history, { databaseId, rowId: targets.ids[0] });
  expect(
    history.page
      .filter((c: any) => c.batchId === 'helper-undo')
      .every((c: any) => c.undo && c.importGroup === undefined),
  ).toBe(true);
  expect((await owner.query(api.databases.row, { databaseId, rowId: targets.ids[0] }))!.values[paired]).toEqual([]);
}, 120_000);

test('scoped Undo protects persisted derived ABA even without its original source history', async () => {
  const w = await derivedImportFixture(true);
  for (const company of [[w.candidate], []])
    await w.owner.mutation(api.databases.rowsUpdate, {
      databaseId: w.databaseId,
      batchId: 'orphan-derived',
      edits: [{ rowId: w.ordinary, values: { company } }],
    });
  const history = await w.owner.query(api.databases.history, { databaseId: w.databaseId, rowId: w.ordinary });
  const sources = history.page.filter((c: any) => c.batchId === 'orphan-derived' && !c.derived);
  expect(sources).toHaveLength(2);
  // Persisted derived history must stand on its own; it cannot rely on a primary still being present.
  await w.t.run(async (ctx) => {
    for (const c of sources) await ctx.db.delete('databaseChanges', c._id);
  });
  const before = await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} });
  const result = await w.owner.mutation(api.databases.undo, {
    databaseId: w.databaseId,
    batchId: 'shared-import',
    importId: w.importId,
    undoId: 'orphan-derived',
  });
  console.log(
    'persisted derived ABA',
    JSON.stringify({
      result,
      remaining: (await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).rows.map(
        (r) => r.values.title,
      ),
    }),
  );
  expect(result).toEqual({ restored: 0, conflicts: 1, cursor: null });
  expect(await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).toEqual(before);
});

test('scoped Undo refuses a tagged history reference to another workspace row', async () => {
  const w = await fixture();
  const importId = await scopedImport(w, w.databaseId, [['Scoped']], ['title']);
  const foreign = await signIn(w.t, 'Foreignowner');
  const workspaceId = await foreign.mutation(api.workspaces.create, { name: 'Foreign workspace' });
  const databaseId = await foreign.mutation(api.databases.create, { workspaceId, name: 'Foreign rows' });
  const rowId = (await foreign.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Foreign' }] })).ids[0];
  const beforeForeign = await foreign.query(api.databases.row, { databaseId, rowId });
  const before = await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} });
  await w.t.run(async (ctx) => {
    const job = await ctx.db.get('databaseImports', importId);
    if (!job?.importGroup) throw Error('Missing fixture job provenance');
    await ctx.db.insert('databaseChanges', {
      workspaceId: w.workspaceId,
      databaseId: w.databaseId,
      rowId,
      propertyId: 'title',
      before: 'Changed',
      after: 'Foreign',
      by: job.createdBy,
      at: Date.now(),
      batchId: 'shared-import',
      undoDatabaseId: w.databaseId,
      importGroup: job.importGroup,
    });
  });
  let error: unknown;
  let result: unknown;
  try {
    result = await w.owner.mutation(api.databases.undo, {
      databaseId: w.databaseId,
      batchId: 'shared-import',
      undoId: 'foreign-ref-undo',
      importId,
    });
  } catch (e) {
    error = e;
  }
  const afterForeign = await foreign.query(api.databases.row, { databaseId, rowId });
  console.log(
    'tagged foreign row reference',
    JSON.stringify({ result, error: String(error), beforeForeign, afterForeign }),
  );
  expect(String(error)).toContain('Import history provenance is invalid');
  expect(afterForeign).toEqual(beforeForeign);
  expect(await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).toEqual(before);
});

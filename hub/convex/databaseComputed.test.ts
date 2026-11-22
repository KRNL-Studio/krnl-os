import { topicFor } from '../server/engine/runtime';
import { expect, test } from 'vitest';
import { api } from './_generated/api';
import { setup, signIn } from '../tests/setup';
import { rollupValue } from './lib/databaseComputed';
import { rollupOperations, type Property } from '../shared/databases';

test('rollups handle all operations, missing values and empty relations', () => {
  const expected = [3, 2, 6, 3, 2, 4];
  for (const [i, operation] of rollupOperations.slice(0, 6).entries()) {
    const p: Property = { id: 'r', name: 'R', type: 'rollup', settings: { rollup: { relationId: 'rel', operation } } };
    expect(rollupValue(p, [2, null, 4], 3)).toBe(expected[i]);
  }
  const p: Property = {
    id: 'r',
    name: 'R',
    type: 'rollup',
    settings: { rollup: { relationId: 'rel', operation: 'percent_checked' } },
  };
  expect(rollupValue(p, [true, false, true], 3)).toBeCloseTo(2 / 3);
  expect(rollupValue(p, [], 0)).toBe(0);
  for (const operation of ['earliest', 'latest'] as const) {
    p.settings!.rollup!.operation = operation;
    expect(rollupValue(p, [{ start: '2026-10-02' }, { start: '2026-10-01' }], 2)).toEqual({
      start: operation === 'earliest' ? '2026-10-01' : '2026-10-02',
    });
  }
});

test('rollups compute on pages, store only on SQL use, and refresh after edit, link change and undo', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Computed' });
  const target = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Invoices',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  });
  const invoices = await owner.mutation(api.databases.rowsAdd, {
    databaseId: target,
    rows: [
      { title: 'One', amount: 2 },
      { title: 'Two', amount: 4 },
    ],
  });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Companies' });
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'invoices', name: 'Invoices', type: 'relation', settings: { relation: { databaseId: target } } },
      {
        id: 'total',
        name: 'Total',
        type: 'rollup',
        settings: { rollup: { relationId: 'invoices', propertyId: 'amount', operation: 'sum' } },
      },
    ],
  });
  const source = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Acme', invoices: invoices.ids }],
  });
  const rowId = source.ids[0];
  expect((await owner.query(api.databases.row, { databaseId, rowId }))!.values.total).toBe(6);
  expect(await t.run(async (ctx) => Object.hasOwn((await ctx.db.get('databaseRows', rowId))!.values, 'total'))).toBe(
    false,
  );
  const config = {
    sorts: [{ propertyId: 'total', direction: 'desc' }],
    filters: { propertyId: 'total', op: 'gte', value: 1 },
  };
  await owner.mutation(api.databases.saveView, { databaseId, name: 'Totals', type: 'table', config });
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', rowId))!.values.total)).toBe(6);
  const edit = await owner.mutation(api.databases.rowsUpdate, {
    databaseId: target,
    edits: [{ rowId: invoices.ids[0], values: { amount: 10 } }],
  });
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', rowId))!.values.total)).toBe(14);
  expect((await owner.query(api.databases.view, { databaseId, request: config })).rows[0].values.total).toBe(14);
  await owner.mutation(api.databases.undo, { databaseId: target, batchId: edit.batchId, undoId: 'undo-amount' });
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', rowId))!.values.total)).toBe(6);
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId,
    edits: [{ rowId, values: { invoices: [invoices.ids[1]] } }],
  });
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', rowId))!.values.total)).toBe(4);
  await expect(
    owner.mutation(api.databases.rowsUpdate, { databaseId, edits: [{ rowId, values: { total: 99 } }] }),
  ).rejects.toThrow();
});

test('typed formulas compute related values, preview errors, materialize and refresh, and reject cycles', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Formulas' });
  const target = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Invoices',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  });
  const invoices = await owner.mutation(api.databases.rowsAdd, {
    databaseId: target,
    rows: [{ title: 'One', amount: 3 }],
  });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Companies' });
  const properties: Property[] = [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'rel', name: 'Invoices', type: 'relation', settings: { relation: { databaseId: target } } },
    {
      id: 'total',
      name: 'Total',
      type: 'formula',
      settings: { formula: { expression: 'sum(prop("Invoices").prop("Amount")) * 2', resultType: 'number' } },
    },
    {
      id: 'label',
      name: 'Label',
      type: 'formula',
      settings: { formula: { expression: 'prop("Name") + " " + format(prop("Total"))', resultType: 'text' } },
    },
  ];
  await owner.mutation(api.databases.properties, { databaseId, properties });
  const source = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Acme', rel: invoices.ids }],
  });
  const rowId = source.ids[0];
  const row = await owner.query(api.databases.row, { databaseId, rowId });
  expect(row!.values.total).toBe(6);
  expect(row!.values.label).toBe('Acme 6');
  const preview = await owner.query(api.databaseFormulas.preview, {
    databaseId,
    propertyId: 'preview',
    name: 'Preview',
    expression: '1 / 0',
    resultType: 'number',
  });
  expect(preview.rows[0].error).toContain('finite');
  const bad = await owner.query(api.databaseFormulas.preview, {
    databaseId,
    propertyId: 'preview',
    name: 'Preview',
    expression: 'eval("1")',
    resultType: 'number',
  });
  expect(bad.error).toContain('Unknown');
  await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Totals',
    type: 'table',
    config: { sorts: [{ propertyId: 'total', direction: 'desc' }] },
  });
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId: target,
    edits: [{ rowId: invoices.ids[0], values: { amount: 5 } }],
  });
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', rowId))!.values.total)).toBe(10);
  const current = (await owner.query(api.databases.get, { databaseId })).database.properties;
  await expect(
    owner.mutation(api.databases.properties, {
      databaseId,
      properties: current.map((p: Property) =>
        p.id === 'total' ? { ...p, settings: { formula: { expression: 'prop("Label")', resultType: 'text' } } } : p,
      ),
    }),
  ).rejects.toThrow('Circular');
});

test('computed reads and SQL predicates do not reveal restricted related inputs', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Restricted computed' });
  const target = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Secret amounts',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  });
  const inputs = await owner.mutation(api.databases.rowsAdd, {
    databaseId: target,
    rows: [{ title: 'Secret title', amount: 900 }],
  });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Visible',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'rel', name: 'Inputs', type: 'relation', settings: { relation: { databaseId: target } } },
      {
        id: 'total',
        name: 'Total',
        type: 'rollup',
        settings: { rollup: { relationId: 'rel', propertyId: 'amount', operation: 'sum' } },
      },
      {
        id: 'formula',
        name: 'Formula',
        type: 'formula',
        settings: { formula: { expression: 'prop("Total") * 2', resultType: 'number' } },
      },
    ],
  });
  const source = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Visible row', rel: inputs.ids }],
  });
  await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Formula sorted',
    type: 'table',
    config: { sorts: [{ propertyId: 'formula', direction: 'desc' }] },
  });
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
  const guest = await signIn(t, 'Guest');
  await guest.mutation(api.rooms.enter, { code: display });
  const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
  const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Hidden' });
  await owner.mutation(api.folders.setAccess, { folderId, members: [] });
  await t.run((ctx) => ctx.db.patch('databases', target, { projectId, folderId }));
  const row = await guest.query(api.databases.row, { databaseId, rowId: source.ids[0] });
  expect(row!.values.total).toBeNull();
  expect(row!.values.formula).toBeNull();
  expect(row!.computedErrors!.total).toContain('restricted');
  expect(JSON.stringify(row)).not.toContain('Secret title');
  await expect(
    guest.query(api.databases.view, {
      databaseId,
      request: { filters: { propertyId: 'formula', op: 'gt', value: 0 } },
    }),
  ).rejects.toThrow('restricted');
  const archive = await guest.query(api.databaseExport.archivePage, { databaseId });
  expect(archive.rows[0].values).not.toHaveProperty('total');
  expect(archive.rows[0].values).not.toHaveProperty('formula');
});

test('formula property bindings survive local and related renames, and page-only dependents announce changed rows', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Rename' });
  const target = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Inputs',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  });
  const inputs = await owner.mutation(api.databases.rowsAdd, {
    databaseId: target,
    rows: [{ title: 'Input', amount: 4 }],
  });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Output',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'rel', name: 'Inputs', type: 'relation', settings: { relation: { databaseId: target } } },
      {
        id: 'formula',
        name: 'Formula',
        type: 'formula',
        settings: { formula: { expression: 'sum(prop("Inputs").prop("Amount"))', resultType: 'number' } },
      },
    ],
  });
  const sources = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'Output', rel: inputs.ids }],
  });
  const current = (await owner.query(api.databases.get, { databaseId })).database.properties;
  await owner.mutation(api.databases.properties, {
    databaseId,
    properties: current.map((p: Property) => (p.id === 'rel' ? { ...p, name: 'Renamed relation' } : p)),
  });
  const targetSchema = (await owner.query(api.databases.get, { databaseId: target })).database.properties;
  await owner.mutation(api.databases.properties, {
    databaseId: target,
    properties: targetSchema.map((p: Property) => (p.id === 'amount' ? { ...p, name: 'Renamed amount' } : p)),
  });
  t.notices.length = 0;
  await owner.mutation(api.databases.rowsUpdate, {
    databaseId: target,
    edits: [{ rowId: inputs.ids[0], values: { amount: 8 } }],
  });
  const topic = await t.withEngine(() => topicFor(`id:${databaseId}`, `w${workspaceId}`));
  expect(t.notices.some((notice) => notice.topic === topic && notice.tables.includes('databaseRows'))).toBe(true);
  expect((await owner.query(api.databases.row, { databaseId, rowId: sources.ids[0] }))!.values.formula).toBe(8);
  expect(
    await t.run(async (ctx) => Object.hasOwn((await ctx.db.get('databaseRows', sources.ids[0]))!.values, 'formula')),
  ).toBe(false);
});

test('computed values are removed after the final SQL view reference and conversions preserve old inputs in history', async () => {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Stored lifecycle' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Values',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
      { id: 'text', name: 'Old text', type: 'text' },
    ],
  });
  const input = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [{ title: 'One', amount: 3, text: 'Original' }],
  });
  const rowId = input.ids[0];
  const property: Property = {
    id: 'text',
    name: 'Score',
    type: 'formula',
    settings: { formula: { expression: 'prop("Amount") * 2', resultType: 'number' } },
  };
  await owner.mutation(api.databases.convertProperty, { databaseId, property, batchId: 'to-formula' });
  expect((await owner.query(api.databases.row, { databaseId, rowId }))!.values.text).toBe(6);
  expect(await t.run(async (ctx) => Object.hasOwn((await ctx.db.get('databaseRows', rowId))!.values, 'text'))).toBe(
    false,
  );
  expect(
    (await owner.query(api.databases.history, { databaseId, rowId })).page.some(
      (change: any) => change.batchId === 'to-formula' && change.before === 'Original',
    ),
  ).toBe(true);
  const viewId = await owner.mutation(api.databases.saveView, {
    databaseId,
    name: 'Score',
    type: 'table',
    config: { sorts: [{ propertyId: 'text', direction: 'desc' }] },
  });
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', rowId))!.values.text)).toBe(6);
  await owner.mutation(api.databases.saveView, { databaseId, viewId, name: 'Score', type: 'table', config: {} });
  expect(await t.run(async (ctx) => Object.hasOwn((await ctx.db.get('databaseRows', rowId))!.values, 'text'))).toBe(
    false,
  );
  await owner.mutation(api.databases.convertProperty, {
    databaseId,
    property: { id: 'text', name: 'Score', type: 'number' },
    batchId: 'to-number',
  });
  expect((await owner.query(api.databases.row, { databaseId, rowId }))!.values.text).toBe(6);
});

test('batched inserts materialize formulas and key upserts refresh foreign rollups through plain targets', async () => {
  const t = setup();
  const owner = await signIn(t, 'Batch computed');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Batch computed' });
  const target = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Plain targets',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  });
  const added = await owner.mutation(api.databases.rowsAdd, {
    databaseId: target,
    rows: [{ title: 'Existing', amount: 2 }],
  });
  const source = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Rollups',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'rel', name: 'Targets', type: 'relation', settings: { relation: { databaseId: target, twoWay: false } } },
      {
        id: 'total',
        name: 'Total',
        type: 'rollup',
        settings: { rollup: { relationId: 'rel', propertyId: 'amount', operation: 'sum' } },
      },
    ],
  });
  const linked = await owner.mutation(api.databases.rowsAdd, {
    databaseId: source,
    rows: [{ title: 'Linked', rel: added.ids }],
  });
  await owner.mutation(api.databases.saveView, {
    databaseId: source,
    name: 'Totals',
    type: 'table',
    config: { sorts: [{ propertyId: 'total', direction: 'desc' }] },
  });
  const upsert = await owner.mutation(api.databases.rowsAdd, {
    databaseId: target,
    keyProperty: 'title',
    rows: [
      { title: 'Existing', amount: 7 },
      { title: 'Fresh', amount: 3 },
    ],
  });
  expect(upsert.added).toBe(1);
  expect(upsert.updated).toBe(1);
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', linked.ids[0]))!.values.total)).toBe(7);
  await owner.mutation(api.databases.undo, { databaseId: target, batchId: upsert.batchId, undoId: 'undo-key-upsert' });
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', linked.ids[0]))!.values.total)).toBe(2);

  const formulas = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Local formulas',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
      {
        id: 'double',
        name: 'Double',
        type: 'formula',
        settings: { formula: { expression: 'prop("Amount") * 2', resultType: 'number' } },
      },
    ],
  });
  await owner.mutation(api.databases.saveView, {
    databaseId: formulas,
    name: 'Doubles',
    type: 'table',
    config: { sorts: [{ propertyId: 'double', direction: 'desc' }] },
  });
  const imported = await owner.mutation(api.databases.rowsAdd, {
    databaseId: formulas,
    rows: Array.from({ length: 500 }, (_, i) => ({ title: `Formula ${i}`, amount: i })),
  });
  expect(await t.run(async (ctx) => (await ctx.db.get('databaseRows', imported.ids[499]))!.values.double)).toBe(998);
  const page = await owner.query(api.databases.view, {
    databaseId: formulas,
    request: {
      filters: { propertyId: 'double', op: 'gte', value: 996 },
      sorts: [{ propertyId: 'double', direction: 'desc' }],
    },
  });
  expect(page.total).toBe(2);
  expect(page.rows.map((r: any) => r.values.double)).toEqual([998, 996]);
});
test('a text-result formula supports contains filters, as its result type does', async () => {
  const t = setup();
  const owner = await signIn(t, 'Text');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Text formulas' });
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Notes',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'greeting', name: 'Greeting', type: 'formula', settings: { formula: { expression: '"hello"', resultType: 'text' } } },
    ],
  });
  await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'One' }] });
  const filter = { propertyId: 'greeting', op: 'contains', value: 'ell' } as const;
  await owner.mutation(api.databases.saveView, {
    databaseId,
    viewId: (await owner.query(api.databases.get, { databaseId })).views[0]._id,
    name: 'Table',
    type: 'table',
    config: { filters: filter },
  });
  const page = await owner.query(api.databases.view, { databaseId, request: { filters: filter } });
  expect(page.total).toBe(1);
  expect(page.rows[0].values.greeting).toBe('hello');
});
test('a rollup of a rollup across two relation hops returns the same totals as direct reads', async () => {
  const t = setup();
  const owner = await signIn(t, 'Hops');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Hops' });
  const parts = await owner.mutation(api.databases.create, { workspaceId, name: 'Parts' });
  await owner.mutation(api.databases.properties, {
    databaseId: parts,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'amount', name: 'Amount', type: 'number' },
    ],
  });
  await owner.mutation(api.databases.rowsAdd, {
    databaseId: parts,
    rows: [{ title: 'P1', amount: 1 }, { title: 'P2', amount: 2 }, { title: 'P3', amount: 3 }],
  });
  const orders = await owner.mutation(api.databases.create, { workspaceId, name: 'Orders' });
  await owner.mutation(api.databases.properties, {
    databaseId: orders,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'parts', name: 'Parts', type: 'relation', settings: { relation: { databaseId: parts } } },
      {
        id: 'partsTotal',
        name: 'Parts total',
        type: 'rollup',
        settings: { rollup: { relationId: 'parts', propertyId: 'amount', operation: 'sum' } },
      },
    ],
  });
  await owner.mutation(api.databases.rowsAdd, {
    databaseId: orders,
    rows: [
      { title: 'O1', parts: ['P1', 'P2'] },
      { title: 'O2', parts: ['P2', 'P3'] },
    ],
  });
  const customers = await owner.mutation(api.databases.create, { workspaceId, name: 'Customers' });
  await owner.mutation(api.databases.properties, {
    databaseId: customers,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'orders', name: 'Orders', type: 'relation', settings: { relation: { databaseId: orders } } },
      {
        id: 'total',
        name: 'Total',
        type: 'rollup',
        settings: { rollup: { relationId: 'orders', propertyId: 'partsTotal', operation: 'sum' } },
      },
    ],
  });
  const customer = await owner.mutation(api.databases.rowsAdd, {
    databaseId: customers,
    rows: [{ title: 'Acme', orders: ['O1', 'O2'] }],
  });
  const row = await owner.query(api.databases.row, { databaseId: customers, rowId: customer.ids[0] });
  expect(row!.values.total).toBe(8);
});

test('formulas compare select and status values by label or option id, and output labels', async () => {
  const t = setup();
  const owner = await signIn(t, 'Labels');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Labels' });
  const option = (id: string, name: string) => ({ id, name, color: 'gray' });
  const formula = (
    id: string,
    name: string,
    expression: string,
    resultType: 'number' | 'text' | 'checkbox' = 'number',
  ) => ({
    id,
    name,
    type: 'formula' as const,
    settings: { formula: { expression, resultType } },
  });
  // The two formulas as they are written in Notion, plus the same logic written against option ids.
  const dueMinutes = `if(prop("Status") == "Scheduled" and not(empty(prop("Due at"))), dateBetween(prop("Due at"), date("2026-01-01T00:00:00Z"), "minutes"), null)`;
  const sentMinutes = `if(prop("Direction") == "Outbound" and not(empty(prop("Sent at"))) and prop("Status") != "Scheduled" and prop("Status") != "Cancelled (not sent)", dateBetween(prop("Sent at"), date("2026-01-01T00:00:00Z"), "minutes"), null)`;
  const databaseId = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Email Touches',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      {
        id: 'status',
        name: 'Status',
        type: 'status',
        settings: { options: [option('o0', 'Scheduled'), option('o1', 'Sent'), option('o6', 'Cancelled (not sent)')] },
      },
      {
        id: 'direction',
        name: 'Direction',
        type: 'select',
        settings: { options: [option('o0', 'Outbound'), option('o1', 'Inbound')] },
      },
      {
        id: 'tags',
        name: 'Tags',
        type: 'multi_select',
        settings: { options: [option('t1', 'Urgent'), option('t2', 'Follow up')] },
      },
      { id: 'due', name: 'Due at', type: 'date' },
      { id: 'sent', name: 'Sent at', type: 'date' },
      formula('dueByName', 'Due minutes', dueMinutes),
      formula('sentByName', 'Sent minutes', sentMinutes),
      formula('dueById', 'Due by id', dueMinutes.replace('"Scheduled"', '"o0"')),
      formula('notCancelled', 'Not cancelled', 'prop("Status") != "Cancelled (not sent)"', 'checkbox'),
      formula('urgent', 'Urgent', 'if(contains(prop("Tags"), "Urgent"), 1, 0)'),
      formula('followById', 'Follow up by id', 'if(contains(prop("Tags"), "t2"), 1, 0)'),
      formula('statusText', 'Status text', 'concat(prop("Status"), "!")', 'text'),
      formula('statusFormat', 'Status format', 'format(prop("Status")) + " / " + format(prop("Direction"))', 'text'),
      formula('inboundById', 'Inbound by id', 'if(prop("Direction") == "o1", 1, 0)'),
      formula('beforeSent', 'Status id before o1', 'if(prop("Status") < "o1", 1, 0)'),
    ],
  });
  const added = await owner.mutation(api.databases.rowsAdd, {
    databaseId,
    rows: [
      { title: 'Scheduled', status: 'o0', direction: 'o0', due: { start: '2026-01-02T00:00:00Z' }, tags: ['t1'] },
      { title: 'Sent', status: 'o1', direction: 'o0', sent: { start: '2026-01-03T00:00:00Z' }, tags: ['t1', 't2'] },
      { title: 'Cancelled', status: 'o6', direction: 'o0', sent: { start: '2026-01-03T00:00:00Z' } },
      { title: 'Inbound', status: 'o1', direction: 'o1', sent: { start: '2026-01-03T00:00:00Z' } },
    ],
  });
  const page = await owner.query(api.databases.view, { databaseId, request: {} });
  const byTitle = Object.fromEntries(page.rows.map((row) => [row.values.title, row.values]));
  expect(byTitle.Scheduled).toMatchObject({
    dueByName: 1440,
    dueById: 1440,
    sentByName: null,
    urgent: 1,
    followById: 0,
  });
  expect(byTitle.Sent).toMatchObject({
    dueByName: null,
    sentByName: 2880,
    notCancelled: true,
    urgent: 1,
    followById: 1,
    statusText: 'Sent!',
    statusFormat: 'Sent / Outbound',
  });
  expect(byTitle.Cancelled).toMatchObject({
    sentByName: null,
    notCancelled: false,
    statusText: 'Cancelled (not sent)!',
  });
  expect(byTitle.Inbound).toMatchObject({ sentByName: null, inboundById: 1 });
  expect(byTitle.Scheduled.beforeSent).toBe(1);
  expect(byTitle.Sent.beforeSent).toBe(0);
  // A saved view that sorts by a formula stores its value on the row. Plant a value a pre-fix build could
  // have stored, then save the property again (what the property editor's Save sends): the stored value is rewritten.
  await owner.mutation(api.databases.saveView, {
    databaseId,
    viewId: (await owner.query(api.databases.get, { databaseId })).views[0]._id,
    name: 'Table',
    type: 'table',
    config: { sorts: [{ propertyId: 'dueByName', direction: 'asc' }] },
  });
  const scheduledId = added.ids[0];
  const stored = () => t.run(async (ctx) => (await ctx.db.get('databaseRows', scheduledId))!.values.dueByName);
  expect(await stored()).toBe(1440);
  await t.run(async (ctx) => {
    const row = (await ctx.db.get('databaseRows', scheduledId))!;
    await ctx.db.patch('databaseRows', scheduledId, { values: { ...row.values, dueByName: null } });
  });
  expect(await stored()).toBeNull();
  const { database } = await owner.query(api.databases.get, { databaseId });
  await owner.mutation(api.databases.properties, { databaseId, properties: database.properties });
  expect(await stored()).toBe(1440);
});

test('a formula reads a related select by label or option id', async () => {
  const t = setup();
  const owner = await signIn(t, 'Related');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Related labels' });
  const contacts = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Contacts',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      {
        id: 'stage',
        name: 'Stage',
        type: 'select',
        settings: { options: [{ id: 'o0', name: 'Lead', color: 'gray' }, { id: 'o1', name: 'Customer', color: 'gray' }] },
      },
    ],
  });
  const people = await owner.mutation(api.databases.rowsAdd, {
    databaseId: contacts,
    rows: [
      { title: 'Ana', stage: 'o1' },
      { title: 'Ben', stage: 'o0' },
    ],
  });
  const deals = await owner.mutation(api.databases.create, {
    workspaceId,
    name: 'Deals',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'contact', name: 'Contact', type: 'relation', settings: { relation: { databaseId: contacts } } },
      {
        id: 'isCustomer',
        name: 'Is customer',
        type: 'formula',
        settings: { formula: { expression: 'contains(prop("Contact").prop("Stage"), "Customer")', resultType: 'checkbox' } },
      },
      {
        id: 'isCustomerById',
        name: 'Is customer by id',
        type: 'formula',
        settings: { formula: { expression: 'contains(prop("Contact").prop("Stage"), "o1")', resultType: 'checkbox' } },
      },
      {
        id: 'stageText',
        name: 'Stage text',
        type: 'formula',
        settings: { formula: { expression: 'concat("Stage: ", format(prop("Contact").prop("Stage")))', resultType: 'text' } },
      },
    ],
  });
  const added = await owner.mutation(api.databases.rowsAdd, {
    databaseId: deals,
    rows: [
      { title: 'Deal 1', contact: [people.ids[0]] },
      { title: 'Deal 2', contact: [people.ids[1]] },
    ],
  });
  const first = await owner.query(api.databases.row, { databaseId: deals, rowId: added.ids[0] });
  const second = await owner.query(api.databases.row, { databaseId: deals, rowId: added.ids[1] });
  expect(first!.values).toMatchObject({ isCustomer: true, isCustomerById: true, stageText: 'Stage: Customer' });
  expect(second!.values).toMatchObject({ isCustomer: false, isCustomerById: false, stageText: 'Stage: Lead' });
});

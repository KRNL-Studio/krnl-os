import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { readCsv } from '../shared/databaseCsv';
import { importHeaderLabels, importMapping } from '../shared/databaseImport';
import type { Property } from '../shared/databases';

const option = (id: string, name: string) => ({ id, name, color: 'blue' });
const properties: Property[] = [
  { id: 'title', name: 'Name', type: 'title' },
  { id: 'email', name: 'Email', type: 'email' },
  { id: 'stage', name: 'Stage', type: 'select', settings: { options: [option('new', 'New'), option('won', 'Won')] } },
  { id: 'deal', name: 'Deal value', type: 'number' },
  { id: 'score', name: 'Score', type: 'number' },
  { id: 'follow', name: 'Follow up on', type: 'date' },
  { id: 'tags', name: 'Tags', type: 'multi_select', settings: { options: [option('hot', 'hot'), option('cold', 'cold')] } },
];

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Imports' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads', properties });
  return { t, owner, databaseId, workspaceId };
}
type World = Awaited<ReturnType<typeof world>>;
const propertiesOf = (t: World['t'], databaseId: Id<'databases'>) =>
  t.run(async (ctx) => (await ctx.db.get('databases', databaseId))!.properties as Property[]);

/** What the import dialog does: map the columns, send the rows in chunks, start the job, wait for it. */
async function importCsv(
  { t, owner, databaseId }: Pick<World, 't' | 'owner' | 'databaseId'>,
  text: string,
  options: { keyProperty?: string; chunk?: number } = {},
) {
  const csv = readCsv(text);
  let next = 0;
  const current = await propertiesOf(t, databaseId);
  const mapping = importMapping(csv, current, () => `p_new${Date.now()}_${next++}`);
  const newProperties = mapping.filter((p): p is Property => !!p && !current.some((old) => old.id === p.id));
  const batchId = `batch-${Math.random().toString(36).slice(2)}`;
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId,
    total: csv.records.length,
    columns: mapping.map((p) => p?.id ?? null),
    newProperties,
    ...(options.keyProperty ? { keyProperty: options.keyProperty } : {}),
  });
  const size = options.chunk ?? 500;
  for (let offset = 0; offset < csv.records.length; offset += size)
    await owner.mutation(api.databaseImports.addChunk, { importId, offset, records: csv.records.slice(offset, offset + size) });
  await owner.mutation(api.databaseImports.run, { importId });
  await t.finishAllScheduledFunctions(() => {});
  return { importId, batchId, job: await owner.query(api.databaseImports.get, { importId }) };
}
const titles = async (owner: World['owner'], databaseId: Id<'databases'>) =>
  (await owner.query(api.databases.view, { databaseId, request: { limit: 500 } })).rows.map((r: any) => r.values.title).sort();

// The audit file: 28 rows by 8 columns, with blank follow-up dates and scores.
const header = 'Name,Email,Stage,Deal value,Score,Follow up on,Tags,Notes';
function auditFile(rows = 28) {
  const lines = [header];
  for (let i = 1; i <= rows; i++)
    lines.push(`Lead ${i},lead${i}@example.com,${i % 2 ? 'New' : 'Won'},${i * 100},${i % 3 ? '' : '0.5'},${i % 4 ? '' : '2026-12-01'},hot,note ${i}`);
  return lines.join('\n');
}

test('a 28 row file with blank dates and scores ends as done, with every row added', async () => {
  const w = await world();
  const { job, batchId } = await importCsv(w, auditFile());
  expect(job).toMatchObject({ status: 'done', total: 28, done: 28, added: 28, updated: 0, errorCount: 0 });
  expect(await titles(w.owner, w.databaseId)).toHaveLength(28);
  const rows = (await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: { limit: 500 } })).rows;
  const first = rows.find((r: any) => r.values.title === 'Lead 1');
  expect(first?.values).toMatchObject({ deal: 100, score: null, follow: null });
  // The Notes column was new: it became a property, and the rows carry it.
  expect((await propertiesOf(w.t, w.databaseId)).map((p) => p.name)).toContain('Notes');
  // One batch, so Undo reverts the import as a whole.
  const undone = await w.owner.mutation(api.databases.undo, { databaseId: w.databaseId, batchId, undoId: 'undo-import' });
  expect(undone).toMatchObject({ restored: 28, conflicts: 0 });
  expect(await titles(w.owner, w.databaseId)).toHaveLength(0);
});

test('a file with bad rows ends as failed, names each row and its cell, and writes nothing', async () => {
  const w = await world();
  const text = [
    header,
    'Fine,fine@example.com,New,100,0.5,2026-11-01,hot,ok',
    'Bad number,badnum@example.com,New,abc,0.1,2026-11-03,cold,x',
    'Bad date,baddate@example.com,New,100,0.2,31/12/2026,cold,x',
    'Unknown stage,stage@example.com,Maybe,100,0.2,2026-11-05,cold,x',
  ].join('\n');
  const { job } = await importCsv(w, text);
  expect(job.status).toBe('failed');
  expect(job).toMatchObject({ errorCount: 3, added: 0 });
  expect(job.message).toContain('Nothing was imported');
  expect(job.errors).toEqual([
    { row: 3, message: expect.stringContaining('Deal value') },
    { row: 4, message: expect.stringContaining('Follow up on') },
    { row: 5, message: expect.stringContaining('Stage') },
  ]);
  expect(await titles(w.owner, w.databaseId)).toEqual([]);
  // The dialog finds the same ending when it opens again.
  expect(await w.owner.query(api.databaseImports.latest, { databaseId: w.databaseId })).toMatchObject({ status: 'failed', errorCount: 3 });
});

test('rows go in chunks, and a key column updates the rows an earlier import added', async () => {
  const w = await world();
  const first = await importCsv(w, auditFile(1200), { chunk: 400 });
  expect(first.job).toMatchObject({ status: 'done', added: 1200 });
  const again = auditFile(1210).replace(/note (\d+)/g, 'again $1');
  const second = await importCsv(w, again, { keyProperty: 'email' });
  expect(second.job).toMatchObject({ status: 'done', added: 10, updated: 1200 });
  expect((await w.t.run((ctx) => ctx.db.get('databases', w.databaseId)))!.rowCount).toBe(1210);
});

test('a write the check could not foresee ends the import as failed, with the reason', async () => {
  const w = await world();
  await w.owner.mutation(api.databases.rowsAdd, {
    databaseId: w.databaseId,
    rows: [
      { title: 'One', email: 'same@example.com' },
      { title: 'Two', email: 'same@example.com' },
    ],
  });
  const { job } = await importCsv(w, `${header}\nThree,same@example.com,New,1,0.1,,hot,x`, { keyProperty: 'email' });
  expect(job).toMatchObject({ status: 'failed', added: 0 });
  expect(job.message).toContain('Key matches several rows');
  expect(await titles(w.owner, w.databaseId)).toEqual(['One', 'Two']);
});

test('one import runs at a time, and only its owner can see it or feed it rows', async () => {
  const w = await world();
  const other = await signIn(w.t, 'Other');
  const start = (who: World['owner']) =>
    who.mutation(api.databaseImports.start, {
      databaseId: w.databaseId,
      batchId: 'b',
      total: 1,
      columns: ['title'],
      newProperties: [],
    });
  const importId = await start(w.owner);
  await expect(start(w.owner)).rejects.toThrow(/still running/);
  await expect(other.query(api.databaseImports.get, { importId })).rejects.toThrow();
  await expect(other.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['x']] })).rejects.toThrow();
  // Rows must arrive in order, and a chunk sent twice is kept once.
  await expect(w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 5, records: [['x']] })).rejects.toThrow(/out of order/);
  await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Only']] });
  expect(await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Only']] })).toEqual({ received: 1 });
  await w.owner.mutation(api.databaseImports.cancel, { importId });
  expect(await w.owner.query(api.databaseImports.get, { importId })).toMatchObject({ status: 'failed', message: 'The import was cancelled.' });
  // Cancelled, so the next one may start.
  await start(w.owner);
});

test('cancelling clears every chunk, even when the upload used more than 101 chunks', async () => {
  const { t, owner, databaseId } = await world();
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId: 'many-chunks',
    total: 103,
    columns: ['title'],
    newProperties: [],
  });
  for (let offset = 0; offset < 103; offset++)
    await owner.mutation(api.databaseImports.addChunk, { importId, offset, records: [['Lead']] });
  await owner.mutation(api.databaseImports.cancel, { importId });
  await t.finishAllScheduledFunctions(() => {});
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({ status: 'failed' });
  expect(await t.run((ctx) => ctx.db.query('databaseImportChunks')
    .withIndex('by_importId_and_offset', (q) => q.eq('importId', importId)).first())).toBeNull();
});

test.each([
  ['removed', 'its property was removed.'],
  ['automatic', 'its property is now filled in automatically.'],
] as const)('stops an import when a mapped property is %s', async (change, reason) => {
  const { t, owner, databaseId } = await world();
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId, batchId: 'mapping-change', total: 1, columns: ['title', 'notes'],
    headers: ['Company', 'Sales notes'], newProperties: [{ id: 'notes', name: 'Notes', type: 'text' }],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Acme', 'Keep this']] });
  await t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  if (change === 'removed') {
    await owner.mutation(api.databases.properties, { databaseId, properties });
  } else {
    expect(await t.mutation(internal.databaseImports.process, { importId })).toEqual({ finished: false });
    expect((await owner.query(api.databaseImports.get, { importId })).status).toBe('writing');
    await owner.mutation(api.databases.convertProperty, {
      databaseId, property: { id: 'notes', name: 'Notes', type: 'created_time' }, batchId: 'make-automatic',
    });
  }
  await t.action(internal.databaseImports.work, { importId });
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({
    status: 'failed', added: 0, message: `The column Sales notes can no longer be imported: ${reason}`,
  });
  expect(await titles(owner, databaseId)).toEqual([]);
});

test('stages an array for older workers and reads already staged JSON strings', async () => {
  const { t, owner, databaseId } = await world();
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId, batchId: 'rolling-deploy', total: 2, columns: ['title', 'email'], keyProperty: 'email', newProperties: [],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['First', 'first@example.com']] });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Second', 'second@example.com']] });
  await t.run(async (ctx) => {
    const chunks = await ctx.db.query('databaseImportChunks')
      .withIndex('by_importId_and_offset', (q) => q.eq('importId', importId)).take(2);
    expect(chunks[0].records).toEqual([['First', 'first@example.com']]);
    await ctx.db.patch('databaseImportChunks', chunks[1]._id, {
      records: JSON.stringify([['Second', 'second@example.com']]), originalRecords: undefined,
    });
  });
  await owner.mutation(api.databaseImports.run, { importId });
  await t.finishAllScheduledFunctions(() => {});
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({ status: 'done', added: 2 });
  expect(await titles(owner, databaseId)).toEqual(['First', 'Second']);
});

test.each(['key', 'person'] as const)('refuses a fresh or legacy chunk that can alias a %s', async (kind) => {
  const { t, owner, databaseId } = await world();
  await owner.mutation(api.databases.rowsAdd, { databaseId, rows: [{ title: 'Original', email: 'old@example.com' }] });
  for (const legacy of [false, true]) {
    const key = kind === 'key';
    const property = key ? 'email' : 'person';
    const importId = await owner.mutation(api.databaseImports.start, {
      databaseId, batchId: `alias-${legacy}`, total: 1, columns: ['title', property],
      newProperties: !key && !legacy ? [{ id: 'person', name: 'Person', type: 'person' }] : [],
      ...(key ? { keyProperty: property } : {}),
    });
    const records = [['Replacement', key ? 'old\0@example.com' : 'Ow\0ner']];
    if (!legacy) {
      await expect(owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records })).rejects.toThrow('null character');
      await owner.mutation(api.databaseImports.cancel, { importId });
      continue;
    }
    await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Replacement', key ? 'old@example.com' : 'Owner']] });
    await t.run(async (ctx) => {
      const chunk = await ctx.db.query('databaseImportChunks')
        .withIndex('by_importId_and_offset', (q) => q.eq('importId', importId)).first();
      await ctx.db.patch('databaseImportChunks', chunk!._id, { originalRecords: undefined });
    });
    await owner.mutation(api.databaseImports.run, { importId });
    await t.finishAllScheduledFunctions(() => {});
    expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({
      status: 'checking', added: 0, updated: 0, sourceNeeded: 1,
    });
    await expect(owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records })).rejects.toThrow('null character');
    await owner.mutation(api.databaseImports.cancel, { importId });
    expect(await titles(owner, databaseId)).toEqual(['Original']);
  }
});

test.each(['relation title', 'relation ID', 'option name', 'option ID', 'multi-select'] as const)(
  'refuses a fresh or legacy chunk that can alias the %s',
  async (kind) => {
    const { t, owner, databaseId, workspaceId } = await world();
    let property = kind === 'multi-select' ? 'tags' : 'stage';
    let reference = kind === 'option name' ? 'New' : kind === 'option ID' ? 'new' : 'hot, cold';
    let relation: Property | undefined;
    if (kind === 'relation title' || kind === 'relation ID') {
      const relatedId = await owner.mutation(api.databases.create, { workspaceId, name: 'Companies', properties });
      await owner.mutation(api.databases.rowsAdd, { databaseId: relatedId, rows: [{ title: 'Acme' }] });
      const rows = (await owner.query(api.databases.view, { databaseId: relatedId, request: { limit: 1 } })).rows;
      reference = kind === 'relation title' ? 'Acme' : rows[0]._id;
      property = 'company';
      relation = { id: property, name: 'Company', type: 'relation', settings: { relation: { databaseId: relatedId, twoWay: false } } };
    }
    for (const legacy of [false, true]) {
      const importId = await owner.mutation(api.databaseImports.start, {
        databaseId, batchId: `reference-${legacy}`, total: 1, columns: ['title', property],
        newProperties: relation && !legacy ? [relation] : [],
      });
      if (!legacy) {
        const records = [['Unsafe', `${reference[0]}\0${reference.slice(1)}`]];
        await expect(owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records })).rejects.toThrow('null character');
        await owner.mutation(api.databaseImports.cancel, { importId });
        continue;
      }
      await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Unsafe', reference]] });
      await t.run(async (ctx) => {
        const chunk = await ctx.db.query('databaseImportChunks')
          .withIndex('by_importId_and_offset', (q) => q.eq('importId', importId)).first();
        await ctx.db.patch('databaseImportChunks', chunk!._id, { originalRecords: undefined });
      });
      await owner.mutation(api.databaseImports.run, { importId });
      await t.finishAllScheduledFunctions(() => {});
      expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({
        status: 'checking', added: 0, updated: 0, sourceNeeded: 1,
      });
      await owner.mutation(api.databaseImports.cancel, { importId });
      expect(await titles(owner, databaseId)).toEqual([]);
    }
  },
);

test('uses the column number when a removed property had a NUL-only header', async () => {
  const { t, owner, databaseId } = await world();
  const columns = ['title', 'notes'];
  const headers = ['Company', '\0'];
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId, batchId: 'nul-header', total: 1, columns, headers,
    newProperties: [{ id: 'notes', name: 'Notes', type: 'text' }],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Acme', 'Keep this']] });
  await owner.mutation(api.databases.properties, { databaseId, properties });
  await owner.mutation(api.databaseImports.run, { importId });
  await t.finishAllScheduledFunctions(() => {});
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({
    headers: ['Company', ''], status: 'failed', added: 0,
    message: 'The column 2 can no longer be imported: its property was removed.',
  });
  expect(await titles(owner, databaseId)).toEqual([]);
  expect(importHeaderLabels(headers, columns)).toEqual(['Company', '']);
});

test('imports one row when its skipped CSV header would exceed the native request limit', async () => {
  const { t, owner, databaseId } = await world();
  const prefix = 'a'.repeat(199);
  const csv = readCsv(`Name,${'x'.repeat(3 * 1024 * 1024)},${prefix}\0😀tail\nAcme,ignore,lead@example.com`);
  const columns = ['title', null, 'email'];
  const args = {
    databaseId, batchId: 'skipped-header', total: 1, columns,
    headers: importHeaderLabels(csv.headers, columns), newProperties: [],
  };
  expect(Buffer.byteLength(JSON.stringify(args))).toBeLessThan(2 * 1024 * 1024);
  expect(args.headers).toEqual(['Name', '', prefix]);
  const importId = await owner.mutation(api.databaseImports.start, args);
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: csv.records });
  await owner.mutation(api.databaseImports.run, { importId });
  await t.finishAllScheduledFunctions(() => {});
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({ headers: args.headers, status: 'done', added: 1 });
  expect(await titles(owner, databaseId)).toEqual(['Acme']);
});

test.each(['email', null])('rejects an overlong start label with a column mapped to %s', async (column) => {
  const { owner, databaseId } = await world();
  await expect(owner.mutation(api.databaseImports.start, {
    databaseId, batchId: 'oversized-label', total: 1, columns: ['title', column],
    headers: ['Name', '😀'.repeat(101)], newProperties: [],
  })).rejects.toThrow('Invalid import');
});

test('a partial legacy import resumes in the same batch after the owner resupplies the source', async () => {
  const { t, owner, databaseId, workspaceId } = await world();
  const { display } = await owner.mutation(api.rooms.createCode, { workspaceId, role: 'admin' });
  const other = await signIn(t, 'Editor');
  await other.mutation(api.rooms.enter, { code: display });
  const batchId = 'legacy-partial';
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId, batchId, total: 2, columns: ['title', 'stage'], newProperties: [],
  });
  const records = [['Second', 'Won']];
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['First', 'New']] });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records });
  await t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  for (let i = 0; i < 3; i++) await t.mutation(internal.databaseImports.process, { importId });
  await t.run(async (ctx) => {
    const chunk = await ctx.db.query('databaseImportChunks')
      .withIndex('by_importId_and_offset', (q) => q.eq('importId', importId).eq('offset', 1)).first();
    await ctx.db.patch('databaseImportChunks', chunk!._id, { records, originalRecords: undefined });
  });
  expect(await t.mutation(internal.databaseImports.process, { importId })).toEqual({ finished: true });
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({
    status: 'writing', batchId, done: 1, added: 1, sourceNeeded: 1,
  });
  await expect(other.mutation(api.databaseImports.addChunk, { importId, offset: 1, records })).rejects.toThrow('No such import');
  await expect(owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Wrong', 'Won']] }))
    .rejects.toThrow('These rows do not match');
  await expect(owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Second', 'W\0on']] }))
    .rejects.toThrow('null character');
  expect(await titles(owner, databaseId)).toEqual(['First']);
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records });
  await t.finishAllScheduledFunctions(() => {});
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({ status: 'done', added: 2, batchId });
  expect(await titles(owner, databaseId)).toEqual(['First', 'Second']);
  expect(await owner.mutation(api.databases.undo, { databaseId, batchId, undoId: 'undo-resumed' }))
    .toMatchObject({ restored: 2, conflicts: 0 });
});

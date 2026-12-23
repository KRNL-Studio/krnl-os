import { expect, test } from 'vitest';
import { api, type Id } from '../shared/api';
import { setup, signIn } from './setup';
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
  {
    id: 'tags',
    name: 'Tags',
    type: 'multi_select',
    settings: { options: [option('hot', 'hot'), option('cold', 'cold')] },
  },
];

async function world() {
  const t = setup();
  const owner = await signIn(t, 'Owner');
  const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Imports' });
  const databaseId = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads', properties });
  return { t, owner, databaseId, workspaceId };
}
type World = Awaited<ReturnType<typeof world>>;
const propertiesOf = async (owner: World['owner'], databaseId: Id<'databases'>) =>
  (await owner.query(api.databases.get, { databaseId }))!.database.properties;

/** What the import dialog does: map the columns, send the rows in chunks, start the job, wait for it. */
async function importCsv(
  { t, owner, databaseId }: Pick<World, 't' | 'owner' | 'databaseId'>,
  text: string,
  options: { keyProperty?: string; chunk?: number } = {},
) {
  const csv = readCsv(text);
  let next = 0;
  const current = await propertiesOf(owner, databaseId);
  const mapping = importMapping(csv, current, () => `p_new_${next++}`);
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
    await owner.mutation(api.databaseImports.addChunk, {
      importId,
      offset,
      records: csv.records.slice(offset, offset + size),
    });
  await owner.mutation(api.databaseImports.run, { importId });
  await t.finishAllScheduledFunctions();
  return { importId, batchId, job: await owner.query(api.databaseImports.get, { importId }) };
}
const titles = async (owner: World['owner'], databaseId: Id<'databases'>) =>
  (await owner.query(api.databases.view, { databaseId, request: { limit: 500 } })).rows
    .map((r: any) => r.values.title)
    .sort();

// The audit file: 28 rows by 8 columns, with blank follow-up dates and scores.
const header = 'Name,Email,Stage,Deal value,Score,Follow up on,Tags,Notes';
function auditFile(rows = 28) {
  const lines = [header];
  for (let i = 1; i <= rows; i++)
    lines.push(
      `Lead ${i},lead${i}@example.com,${i % 2 ? 'New' : 'Won'},${i * 100},${i % 3 ? '' : '0.5'},${i % 4 ? '' : '2026-12-01'},hot,note ${i}`,
    );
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
  expect((await propertiesOf(w.owner, w.databaseId)).map((p) => p.name)).toContain('Notes');
  // One batch, so Undo reverts the import as a whole.
  const undone = await w.owner.mutation(api.databases.undo, {
    databaseId: w.databaseId,
    batchId,
    undoId: 'undo-import',
  });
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
  expect(await w.owner.query(api.databaseImports.latest, { databaseId: w.databaseId })).toMatchObject({
    status: 'failed',
    errorCount: 3,
  });
});

test('rows go in chunks, and a key column updates the rows an earlier import added', async () => {
  const w = await world();
  const first = await importCsv(w, auditFile(1200), { chunk: 400 });
  expect(first.job).toMatchObject({ status: 'done', added: 1200 });
  const again = auditFile(1210).replace(/note (\d+)/g, 'again $1');
  const second = await importCsv(w, again, { keyProperty: 'email' });
  expect(second.job).toMatchObject({ status: 'done', added: 10, updated: 1200 });
  expect((await w.owner.query(api.databases.get, { databaseId: w.databaseId }))!.database.rowCount).toBe(1210);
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

test('uses the column number when a removed property had a NUL-only header', async () => {
  const { t, owner, databaseId } = await world();
  const columns = ['title', 'notes'];
  const headers = ['Company', '\0'];
  const importId = await owner.mutation(api.databaseImports.start, {
    databaseId,
    batchId: 'nul-header',
    total: 1,
    columns,
    headers,
    newProperties: [{ id: 'notes', name: 'Notes', type: 'text' }],
  });
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Acme', 'Keep this']] });
  await owner.mutation(api.databases.properties, { databaseId, properties });
  await owner.mutation(api.databaseImports.run, { importId });
  await t.finishAllScheduledFunctions();
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({
    headers: ['Company', ''],
    status: 'failed',
    added: 0,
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
    databaseId,
    batchId: 'skipped-header',
    total: 1,
    columns,
    headers: importHeaderLabels(csv.headers, columns),
    newProperties: [],
  };
  expect(Buffer.byteLength(JSON.stringify(args))).toBeLessThan(2 * 1024 * 1024);
  expect(args.headers).toEqual(['Name', '', prefix]);
  const importId = await owner.mutation(api.databaseImports.start, args);
  await owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: csv.records });
  await owner.mutation(api.databaseImports.run, { importId });
  await t.finishAllScheduledFunctions();
  expect(await owner.query(api.databaseImports.get, { importId })).toMatchObject({
    headers: args.headers,
    status: 'done',
    added: 1,
  });
  expect(await titles(owner, databaseId)).toEqual(['Acme']);
});

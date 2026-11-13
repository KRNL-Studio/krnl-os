import { expect, test } from 'vitest';
import { api, internal } from './_generated/api';
import type { Id } from './_generated/dataModel';
import { setup, signIn } from '../tests/setup';
import { readCsv } from '../shared/databaseCsv';
import { importMapping } from '../shared/databaseImport';
import type { Property } from '../shared/databases';
import postgres from 'postgres';
import { recoverJobs, runDueJobs } from '../server/engine/runtime';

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

test('fresh NUL keys are stored before matching an existing clean key', async () => {
  const w = await world();
  w.databaseId = await w.owner.mutation(api.databases.create, {
    workspaceId: w.workspaceId,
    name: 'Text keys',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'key', name: 'Key', type: 'text' },
    ],
  });
  await w.owner.mutation(api.databases.rowsAdd, { databaseId: w.databaseId, rows: [{ title: 'Existing', key: 'ab' }] });
  const { job } = await importCsv(w, 'Name,Key\nUpdated,a\0b', { keyProperty: 'key' });
  expect(job).toMatchObject({ status: 'done', updated: 1, added: 0 });
  expect(await titles(w.owner, w.databaseId)).toEqual(['Updated']);
});

test.each(['cancel', 'checking'] as const)('more than 101 chunks eventually drain after %s', async (ending) => {
  const w = await world();
  const importId = await w.owner.mutation(api.databaseImports.start, {
    databaseId: w.databaseId,
    batchId: 'many-chunks',
    total: 205,
    columns: ['title', 'deal'],
    newProperties: [],
  });
  for (let offset = 0; offset < 205; offset++)
    await w.owner.mutation(api.databaseImports.addChunk, { importId, offset, records: [['Row', 'abc']] });
  if (ending === 'cancel') {
    await w.owner.mutation(api.databaseImports.cancel, { importId });
    await w.owner.mutation(api.databaseImports.cancel, { importId });
  } else await w.owner.mutation(api.databaseImports.run, { importId });
  await w.t.finishAllScheduledFunctions(() => {});
  const chunks = await w.t.run((ctx) =>
    ctx.db
      .query('databaseImportChunks')
      .withIndex('by_importId_and_offset', (q: any) => q.eq('importId', importId))
      .take(300),
  );
  expect(chunks).toHaveLength(0);
  const job = await w.owner.query(api.databaseImports.get, { importId });
  expect(job.status).toBe('failed');
  expect(job.added).toBe(0);
  expect(await titles(w.owner, w.databaseId)).toEqual([]);
  expect(job.message).toBe(
    ending === 'cancel'
      ? 'The import was cancelled.'
      : 'Nothing was imported. Fix the rows below and import the file again.',
  );
});

test('cleanup persists, recovers an expired hosted mutation lease and leaves another upload alone', async () => {
  const w = await world();
  const sql = postgres('postgres://postgres:postgres@127.0.0.1:54329/postgres', {
    max: 1,
    prepare: false,
    onnotice: () => {},
  });
  // Keep the scheduled continuation pending so this test can exercise the actual recovery path.
  const schema = w.t.schema;
  if (!/^t_[a-f0-9]+$/.test(schema)) throw new Error('Unexpected disposable schema');
  try {
    await sql.unsafe(`create function ${schema}.pause_cleanup() returns trigger language plpgsql as $$ begin
      if new.doc->>'name' = 'databaseImports:cleanup' then
        new.doc = jsonb_set(new.doc, '{scheduledTime}', to_jsonb(9999999999999::float8));
      end if; return new; end $$;
      create trigger pause_cleanup before insert on ${schema}.documents for each row execute function ${schema}.pause_cleanup()`);
    const importId = await w.owner.mutation(api.databaseImports.start, {
      databaseId: w.databaseId,
      batchId: 'durable',
      total: 205,
      columns: ['title'],
      newProperties: [],
    });
    for (let offset = 0; offset < 205; offset++)
      await w.owner.mutation(api.databaseImports.addChunk, { importId, offset, records: [['Row']] });
    await w.owner.mutation(api.databaseImports.cancel, { importId });
    await w.t.finishAllScheduledFunctions(() => {});
    const chunks = () =>
      w.t.run((ctx) =>
        ctx.db
          .query('databaseImportChunks')
          .withIndex('by_importId_and_offset', (q: any) => q.eq('importId', importId))
          .take(300),
      );
    expect(await chunks()).toHaveLength(104);
    const jobs = await w.t.run((ctx) => ctx.db.system.query('_scheduled_functions').take(50));
    const cleanup = jobs.find((job: any) => job.name === 'databaseImports:cleanup');
    expect(cleanup).toBeDefined();
    if (!cleanup) throw new Error('Expected the persisted cleanup job');
    await sql.unsafe(`drop trigger pause_cleanup on ${schema}.documents`);
    // A new engine invocation finds the persisted, expired claim and retries this mutation.
    await sql.unsafe(`update ${schema}.documents set doc = doc || $2::text::jsonb where id = $1`, [
      cleanup._id,
      JSON.stringify({ state: { kind: 'inProgress', leaseUntil: 0 }, scheduledTime: 0 }),
    ]);
    expect(await recoverJobs()).toBe(1);
    const active = await w.owner.mutation(api.databaseImports.start, {
      databaseId: w.databaseId,
      batchId: 'active',
      total: 1,
      columns: ['title'],
      newProperties: [],
    });
    await w.owner.mutation(api.databaseImports.addChunk, { importId: active, offset: 0, records: [['Keep']] });
    await runDueJobs();
    expect(await chunks()).toHaveLength(0);
    expect(await recoverJobs()).toBe(0);
    expect(await w.owner.query(api.databaseImports.get, { importId: active })).toMatchObject({
      status: 'uploading',
      received: 1,
    });
    expect(
      await w.t.run((ctx) =>
        ctx.db
          .query('databaseImportChunks')
          .withIndex('by_importId_and_offset', (q: any) => q.eq('importId', active))
          .take(5),
      ),
    ).toHaveLength(1);
  } finally {
    await sql.end();
  }
});


test.each([false, true])('integrity3 removed mapped property refuses, partial=%s', async (partial) => {
  const w = await world();
  const importId = await w.owner.mutation(api.databaseImports.start, {
    databaseId: w.databaseId,
    batchId: 'lost-map',
    total: 2,
    columns: ['title', 'deal'],
    newProperties: [],
  });
  await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['First', '10']] });
  await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Second', '20']] });
  // Manual committed process transactions avoid racing the automatically scheduled worker.
  await w.t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
  if (partial) for (let i = 0; i < 3; i++) await w.t.mutation(internal.databaseImports.process, { importId });
  await w.owner.mutation(api.databases.properties, {
    databaseId: w.databaseId,
    properties: properties.filter((p) => p.id !== 'deal'),
  });
  await w.t.action(internal.databaseImports.work, { importId });
  const job = await w.owner.query(api.databaseImports.get, { importId });
  const rows = (await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: { limit: 500 } })).rows;
  console.log('integrity3', JSON.stringify({ partial, job, rows }));
  expect(job).toMatchObject({ status: 'failed', added: partial ? 1 : 0, done: partial ? 1 : 0 });
  expect(rows.map((r: any) => r.values.title)).toEqual(partial ? ['First'] : []);
});

async function finishedRecords(
  w: World,
  batchId: string,
  records: string[][],
  columns = ['title', 'deal'],
  keyProperty?: string,
) {
  const importId = await w.owner.mutation(api.databaseImports.start, {
    databaseId: w.databaseId,
    batchId,
    total: records.length,
    columns,
    newProperties: [],
    ...(keyProperty ? { keyProperty } : {}),
  });
  for (let offset = 0; offset < records.length; offset += 500)
    await w.owner.mutation(api.databaseImports.addChunk, {
      importId,
      offset,
      records: records.slice(offset, offset + 500),
    });
  await w.owner.mutation(api.databaseImports.run, { importId });
  await w.t.finishAllScheduledFunctions(() => {});
  expect(await w.owner.query(api.databaseImports.get, { importId })).toMatchObject({ status: 'done' });
  return importId;
}
test('scoped Undo restores only the later upsert and never archives the earlier import row', async () => {
  const w = await world();
  await finishedRecords(w, 'shared', [['Stable', '0']]);
  const id = await finishedRecords(w, 'shared', [['Stable', '1']], ['title', 'deal'], 'title');
  const undone = await w.owner.mutation(api.databases.undo, {
    databaseId: w.databaseId,
    batchId: 'shared',
    undoId: 'undo',
    importId: id,
  });
  expect(undone).toMatchObject({ restored: 1, conflicts: 0 });
  const rows = (await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).rows;
  expect(rows).toHaveLength(1);
  expect(rows[0].values.deal).toBe(0);
});
test.each([false, true])(
  'scoped Undo protects same-batch later ordinary/import ABA work, import=%s',
  async (laterImport) => {
    const w = await world();
    await finishedRecords(w, 'shared', [['Stable', '0']]);
    const id = await finishedRecords(w, 'shared', [['Stable', '1']], ['title', 'deal'], 'title');
    const row = (await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).rows[0];
    if (laterImport) await finishedRecords(w, 'shared', [['Stable', '2']], ['title', 'deal'], 'title');
    else
      await w.owner.mutation(api.databases.rowsUpdate, {
        databaseId: w.databaseId,
        batchId: 'shared',
        edits: [{ rowId: row._id as Id<'databaseRows'>, values: { deal: 2 } }],
      });
    await w.owner.mutation(api.databases.rowsUpdate, {
      databaseId: w.databaseId,
      batchId: 'shared',
      edits: [{ rowId: row._id as Id<'databaseRows'>, values: { deal: 1 } }],
    });
    expect(
      await w.owner.mutation(api.databases.undo, {
        databaseId: w.databaseId,
        batchId: 'shared',
        undoId: 'undo',
        importId: id,
      }),
    ).toMatchObject({ restored: 0, conflicts: 1 });
    expect(
      (await w.owner.query(api.databases.row, { databaseId: w.databaseId, rowId: row._id as Id<'databaseRows'> }))!
        .values.deal,
    ).toBe(1);
  },
);
test('scoped Undo refuses old persisted shared jobs and malformed provenance without broad fallback', async () => {
  const w = await world();
  const importId = await finishedRecords(w, 'shared', [['Imported']]);
  await w.owner.mutation(api.databases.rowsAdd, {
    databaseId: w.databaseId,
    batchId: 'shared',
    rows: [{ title: 'Ordinary' }],
  });
  const args = { databaseId: w.databaseId, batchId: 'shared', undoId: 'undo', importId };
  for (const importGroup of [undefined, 'invalid']) {
    await w.t.run((ctx) => ctx.db.patch('databaseImports', importId, { importGroup }));
    await expect(w.owner.mutation(api.databases.undo, args)).rejects.toThrow(/no reliable Undo provenance/);
    expect(await titles(w.owner, w.databaseId)).toEqual(['Imported', 'Ordinary']);
  }
  await w.t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'writing' }));
  await expect(w.owner.mutation(api.databases.undo, args)).rejects.toThrow(/Only a finished import/);
  await expect(w.owner.mutation(api.databases.undo, { ...args, batchId: 'other' })).rejects.toThrow(
    /batch does not match/,
  );
  const other = await w.owner.mutation(api.databases.create, { workspaceId: w.workspaceId, name: 'Other' });
  await expect(w.owner.mutation(api.databases.undo, { ...args, databaseId: other })).rejects.toThrow(/No such import/);
  const peer = await signIn(w.t, 'Peer');
  const code = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.workspaceId });
  await peer.mutation(api.rooms.enter, { code: code.display });
  await expect(peer.mutation(api.databases.undo, args)).rejects.toThrow(/No such import/);
  const stranger = await signIn(w.t, 'Stranger');
  await expect(stranger.mutation(api.databases.undo, args)).rejects.toThrow();
  await expect(
    w.owner.mutation(api.databases.undo, { ...args, importId: 'invalid' as Id<'databaseImports'> }),
  ).rejects.toThrow();
  await w.owner.mutation(api.databases.undo, { databaseId: w.databaseId, batchId: 'shared', undoId: 'generic' });
  expect(await titles(w.owner, w.databaseId)).toEqual([]);
});
test('database access and conversion refuse before import provenance; readonly cannot undo', async () => {
  const w = await world();
  const importId = await finishedRecords(w, 'batch', [['Row']]);
  const args = { databaseId: w.databaseId, batchId: 'batch', undoId: 'undo', importId };
  await w.t.run((ctx) => ctx.db.patch('databaseImports', importId, { importGroup: undefined }));
  await w.t.run((ctx) =>
    ctx.db.patch('databases', w.databaseId, {
      conversion: {
        batchId: 'convert',
        propertyId: 'deal',
        cursor: null,
        target: { id: 'deal', name: 'Deal', type: 'number' },
      },
    }),
  );
  await expect(w.owner.mutation(api.databases.undo, args)).rejects.toThrow(/being converted/);
  await w.t.run((ctx) => ctx.db.patch('databases', w.databaseId, { conversion: undefined }));
  const peer = await signIn(w.t, 'Reader');
  const code = await w.owner.mutation(api.rooms.createCode, { workspaceId: w.workspaceId });
  await peer.mutation(api.rooms.enter, { code: code.display });
  await w.t.run(async (ctx) => {
    const members = await ctx.db.query('members').collect();
    const member = members.find((m: any) => m.name === 'Reader');
    if (!member) throw new Error('Expected the reader membership');
    await ctx.db.patch('databaseImports', importId, { createdBy: member._id });
    const grant = await ctx.db
      .query('grants')
      .filter((q: any) => q.eq(q.field('memberId'), member._id))
      .first();
    if (!grant) throw new Error('Expected the reader grant');
    await ctx.db.patch('grants', grant._id, { perms: { ...grant.perms, docs: 'view' } });
  });
  await expect(peer.mutation(api.databases.undo, args)).rejects.toThrow(/edit/);
});
test('scoped Undo cursor pages and retries count only tagged changes in a shared batch', async () => {
  const w = await world();
  await w.owner.mutation(api.databases.rowsAdd, {
    databaseId: w.databaseId,
    batchId: 'shared',
    rows: [{ title: 'Ordinary' }],
  });
  const importId = await finishedRecords(
    w,
    'shared',
    Array.from({ length: 501 }, (_, i) => [`Imported ${i}`]),
    ['title'],
  );
  const args = { databaseId: w.databaseId, batchId: 'shared', undoId: 'undo', importId };
  const first = await w.owner.mutation(api.databases.undo, args);
  expect(first).toMatchObject({ restored: 500, conflicts: 0 });
  expect(first.cursor).toBeTruthy();
  if (!first.cursor) throw new Error('Expected the next scoped Undo page');
  expect(await w.owner.mutation(api.databases.undo, { ...args, cursor: first.cursor })).toMatchObject({
    restored: 1,
    conflicts: 0,
  });
  expect(await w.owner.mutation(api.databases.undo, { ...args, cursor: first.cursor })).toMatchObject({
    restored: 0,
    conflicts: 0,
  });
  expect(await titles(w.owner, w.databaseId)).toEqual(['Ordinary']);
}, 120_000);
test('scoped Undo ignores unrelated invalid history before validating or counting it', async () => {
  const w = await world();
  const importId = await finishedRecords(w, 'shared', [['Imported']]);
  const ordinary = await w.owner.mutation(api.databases.rowsAdd, {
    databaseId: w.databaseId,
    batchId: 'ordinary',
    rows: [{ title: 'Ordinary' }],
  });
  const job = await w.owner.query(api.databaseImports.get, { importId });
  await w.t.run((ctx) =>
    ctx.db.insert('databaseChanges', {
      workspaceId: w.workspaceId,
      databaseId: w.databaseId,
      rowId: ordinary.ids[0],
      propertyId: 'missing',
      before: 'invalid',
      after: 'invalid',
      by: job.createdBy,
      at: Date.now(),
      batchId: 'shared',
      undoDatabaseId: w.databaseId,
    }),
  );
  expect(
    await w.owner.mutation(api.databases.undo, {
      databaseId: w.databaseId,
      batchId: 'shared',
      undoId: 'undo',
      importId,
    }),
  ).toMatchObject({ restored: 1, conflicts: 0 });
  expect(await titles(w.owner, w.databaseId)).toEqual(['Ordinary']);
});
test('explicit null and empty skips survive an unrelated schema change', async () => {
  const w = await world();
  const importId = await w.owner.mutation(api.databaseImports.start, {
    databaseId: w.databaseId,
    batchId: 'skip',
    total: 1,
    columns: ['title', null, ''],
    newProperties: [],
  });
  await w.owner.mutation(api.databaseImports.addChunk, {
    importId,
    offset: 0,
    records: [['Keep', 'Ignored', 'Ignored']],
  });
  await w.owner.mutation(api.databases.properties, {
    databaseId: w.databaseId,
    properties: [...properties, { id: 'extra', name: 'Extra', type: 'text' }],
  });
  await w.owner.mutation(api.databaseImports.run, { importId });
  await w.t.finishAllScheduledFunctions(() => {});
  expect(await w.owner.query(api.databaseImports.get, { importId })).toMatchObject({ status: 'done', added: 1 });
});

test('bad tagged history refuses atomically after an eligible source change; public jobs hide internal provenance', async () => {
  const w = await world();
  const ordinary = await w.owner.mutation(api.databases.rowsAdd, {
    databaseId: w.databaseId,
    rows: [{ title: 'Ordinary' }],
  });
  const importId = await w.owner.mutation(api.databaseImports.start, {
    databaseId: w.databaseId,
    batchId: 'batch',
    total: 1,
    columns: ['title'],
    newProperties: [],
  });
  await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Imported']] });
  const job = await w.owner.query(api.databaseImports.get, { importId });
  expect(job.importGroup).toBeUndefined();
  expect((await w.owner.query(api.databaseImports.latest, { databaseId: w.databaseId }))?.importGroup).toBeUndefined();
  const foreignWorkspace = await w.owner.mutation(api.workspaces.create, { name: 'Other history owner' });
  await w.t.run(async (ctx) => {
    const stored = await ctx.db.get('databaseImports', importId);
    if (!stored) throw new Error('Expected the staged import');
    await ctx.db.insert('databaseChanges', {
      workspaceId: foreignWorkspace,
      databaseId: w.databaseId,
      rowId: ordinary.ids[0],
      propertyId: 'missing',
      before: 'bad',
      after: 'bad',
      by: job.createdBy,
      at: Date.now(),
      batchId: 'batch',
      undoDatabaseId: w.databaseId,
      importGroup: stored.importGroup,
    });
  });
  await w.owner.mutation(api.databaseImports.run, { importId });
  await w.t.finishAllScheduledFunctions(() => {});
  const before = await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} });
  await expect(
    w.owner.mutation(api.databases.undo, { databaseId: w.databaseId, batchId: 'batch', undoId: 'undo', importId }),
  ).rejects.toThrow(/history provenance is invalid/);
  expect(await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).toEqual(before);
});

async function automaticImportFixture(w: World, partial: boolean) {
  const importId = await w.owner.mutation(api.databaseImports.start, {
    databaseId: w.databaseId,
    batchId: 'automatic-import',
    total: 2,
    columns: ['title', 'deal'],
    newProperties: [],
  });
  await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['First', '10']] });
  await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 1, records: [['Second', '20']] });
  if (partial) {
    // Commit one writing chunk without racing the hosted background worker.
    await w.t.run((ctx) => ctx.db.patch('databaseImports', importId, { status: 'checking' }));
    for (let i = 0; i < 3; i++) await w.t.mutation(internal.databaseImports.process, { importId });
  }
  const converted = await w.owner.mutation(api.databases.convertProperty, {
    databaseId: w.databaseId,
    property: { id: 'deal', name: 'Deal value', type: 'created_time' },
    batchId: 'make-automatic',
  });
  expect(converted.cursor).toBeNull();
  expect((await propertiesOf(w.t, w.databaseId)).find((p) => p.id === 'deal')?.type).toBe('created_time');
  return importId;
}
test.each([false, true])(
  'mapped property converted to automatic refuses without omitting values, partial=%s',
  async (partial) => {
    const w = await world();
    const importId = await automaticImportFixture(w, partial);
    const before = await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} });
    if (partial) await w.t.action(internal.databaseImports.work, { importId });
    else {
      await w.owner.mutation(api.databaseImports.run, { importId });
      await w.t.finishAllScheduledFunctions(() => {});
    }
    const job = await w.owner.query(api.databaseImports.get, { importId });
    console.log(
      'automatic mapped property',
      JSON.stringify({ partial, job, rows: await titles(w.owner, w.databaseId) }),
    );
    expect(job).toMatchObject({ status: 'failed', added: partial ? 1 : 0, done: partial ? 1 : 0 });
    expect(job.message).toBe(
      `A mapped property can no longer be imported. Start the import again.${partial ? ' 1 rows were already added; Undo removes them.' : ''}`,
    );
    expect(await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).toEqual(before);
    const undo = await w.owner.mutation(api.databases.undo, {
      databaseId: w.databaseId,
      batchId: 'automatic-import',
      undoId: 'undo-converted-import',
      importId,
    });
    // The user's conversion is later work, so it keeps the earlier committed row.
    expect(undo).toEqual({ restored: 0, conflicts: partial ? 1 : 0, cursor: null });
    expect(await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).toEqual(before);
  },
);
test('a removed then recreated manual property with the same ID still consumes the imported column', async () => {
  const w = await world();
  const importId = await w.owner.mutation(api.databaseImports.start, {
    databaseId: w.databaseId,
    batchId: 'manual-recreated',
    total: 1,
    columns: ['title', 'deal'],
    newProperties: [],
  });
  await w.owner.mutation(api.databaseImports.addChunk, { importId, offset: 0, records: [['Manual', '10']] });
  await w.owner.mutation(api.databases.properties, {
    databaseId: w.databaseId,
    properties: properties.filter((p) => p.id !== 'deal'),
  });
  await w.owner.mutation(api.databases.properties, { databaseId: w.databaseId, properties });
  await w.owner.mutation(api.databaseImports.run, { importId });
  await w.t.finishAllScheduledFunctions(() => {});
  expect(await w.owner.query(api.databaseImports.get, { importId })).toMatchObject({ status: 'done', added: 1 });
  expect((await w.owner.query(api.databases.view, { databaseId: w.databaseId, request: {} })).rows[0].values.deal).toBe(
    10,
  );
});
test('member and missing-chunk refusals precede the automatic-mapping guard', async () => {
  const w = await world();
  const importId = await automaticImportFixture(w, false);
  const job = await w.owner.query(api.databaseImports.get, { importId });
  await w.t.run(async (ctx) => {
    await ctx.db.patch('databaseImports', importId, { status: 'checking' });
    const chunk = await ctx.db
      .query('databaseImportChunks')
      .withIndex('by_importId_and_offset', (q: any) => q.eq('importId', importId).eq('offset', 0))
      .first();
    if (!chunk) throw Error('Missing fixture chunk');
    await ctx.db.delete('databaseImportChunks', chunk._id);
    await ctx.db.patch('members', job.createdBy, { removed: true });
  });
  await expect(w.t.mutation(internal.databaseImports.process, { importId })).rejects.toThrow(
    'The member who started this import has left the workspace',
  );
  await w.t.run((ctx) => ctx.db.patch('members', job.createdBy, { removed: false }));
  await expect(w.t.mutation(internal.databaseImports.process, { importId })).rejects.toThrow(
    'Some of the rows were lost. Start the import again.',
  );
  expect(await titles(w.owner, w.databaseId)).toEqual([]);
});

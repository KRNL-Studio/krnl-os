// The oracle for krnl-api's computed values and relations (functions/database_computed.rs and database_relations.rs):
// builds databases with relations, rollups and formulas on today's backend (hub/server/testing.ts, the real engine on
// the test Postgres), then calls today's lib/databaseComputed.ts and lib/databaseRelations.ts helpers, and writes what
// they answered, and what each write changed, to krnl/crates/krnl-api/src/functions/relation_cases.json.
//
// The file holds the documents as they stood before the first case ("documents"), then the cases in order. A case
// that writes gives the documents it changed, added and removed ("changed"), so the Rust test replays every case on
// the same documents and compares each answer and each change.
//
// Run from hub/: ./node_modules/.bin/tsx ../krnl/tools/database-oracle/relations.mts
// It needs the test Postgres (hub/AGENTS.md), or ATLAS_TEST_DATABASE_URL, and makes and drops its own schema.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { pgTest } from '../../../hub/server/testing';
import { api } from '../../../hub/convex/_generated/api';
import * as computed from '../../../hub/convex/lib/databaseComputed';
import * as relations from '../../../hub/convex/lib/databaseRelations';
import { databaseDependents } from '../../../hub/server/engine/runtime';

process.env.TZ = 'UTC';
const postgres = createRequire(new URL('../../../hub/package.json', import.meta.url))('postgres');
const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', { max: 1, onnotice: () => {} });

const t = pgTest();
// Times from here on are the clock's: the Rust test reads any time after this, less a day, as "a time".
const ranAt = Date.now();
const signIn = async (name: string) => {
  const as = t.withIdentity({ name, email: `${name.toLowerCase()}@example.com`, tokenIdentifier: `test|${name}`, subject: name });
  await as.mutation(api.users.ensure, {});
  return as;
};

/** Every document, as the engine gives it (its fields, _id and _creationTime), by id. */
async function documents(): Promise<Map<string, { tbl: string; doc: any }>> {
  const rows = await sql.unsafe(`select id, tbl, creation_time, doc from ${t.schema}.documents order by id`);
  return new Map(rows.map((r: any) => [r.id, { tbl: r.tbl, doc: { ...r.doc, _id: r.id, _creationTime: Number(r.creation_time) } }]));
}
const errorOf = (e: any) => (e?.data && typeof e.data === 'object' ? { code: e.data.code, message: e.data.message } : { message: e instanceof Error ? e.message : String(e) });
const cases: any[] = [];
/** A helper that only reads: its answer, or what it threw. */
async function read(fn: string, args: any[], run: (ctx: any) => Promise<any> | any) {
  const c: any = { fn, args: structuredClone(args) };
  try {
    c.ok = (await t.run(async (ctx) => run(ctx))) ?? null;
  } catch (e) {
    c.error = errorOf(e);
  }
  cases.push(c);
}
/** A helper that writes, run in a transaction of its own: its answer or error, and the documents it changed. */
async function write(fn: string, args: any[], run: (ctx: any) => Promise<any>) {
  const before = await documents();
  const c: any = { fn, args: structuredClone(args) };
  try {
    c.ok = (await t.run(async (ctx) => run(ctx))) ?? null;
  } catch (e) {
    c.error = errorOf(e);
  }
  const after = await documents();
  const changed: any[] = [];
  const added: any[] = [];
  const removed: string[] = [];
  for (const [id, a] of after) {
    if (a.tbl.startsWith('_')) continue;
    const b = before.get(id);
    if (!b) added.push({ table: a.tbl, doc: a.doc });
    else if (JSON.stringify(b.doc) !== JSON.stringify(a.doc)) changed.push({ table: a.tbl, doc: a.doc });
  }
  for (const [id, b] of before) if (!after.has(id) && !b.tbl.startsWith('_')) removed.push(id);
  c.changed = { changed, added, removed };
  cases.push(c);
}
const get = async (id: string) => t.run(async (ctx) => ctx.db.get(id));
const rowsOf = async (databaseId: string) =>
  t.run(async (ctx) =>
    ctx.db.query('databaseRows').withIndex('by_databaseId', (q: any) => q.eq('databaseId', databaseId)).take(1000),
  );

// ---------------------------------------------------------------- the databases
const owner = await signIn('Owner');
const workspaceId = await owner.mutation(api.workspaces.create, { name: 'Relations' });
const options = [
  { id: 'o1', name: 'Gold', color: 'yellow' },
  { id: 'o2', name: 'Silver', color: 'gray' },
];
// C: regions, two hops from leads.
const c = await owner.mutation(api.databases.create, {
  workspaceId,
  name: 'Regions',
  properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'pop', name: 'Population', type: 'number' },
  ],
});
const regions = (await owner.mutation(api.databases.rowsAdd, { databaseId: c, rows: [{ title: 'North', pop: 10.5 }, { title: 'South', pop: 2 }, { title: 'Smith, John', pop: 1 }] })).ids;
// B: companies, linked from leads and to regions.
const b = await owner.mutation(api.databases.create, {
  workspaceId,
  name: 'Companies',
  properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'amount', name: 'Amount', type: 'number', settings: { number: { format: 'dollar' } } },
    { id: 'founded', name: 'Founded', type: 'date' },
    { id: 'active', name: 'Active', type: 'checkbox' },
    { id: 'tier', name: 'Tier', type: 'select', settings: { options } },
  ],
});
await owner.mutation(api.databases.properties, {
  databaseId: b,
  properties: [
    ...(await get(b)).properties,
    { id: 'region', name: 'Region', type: 'relation', settings: { relation: { databaseId: c } } },
    { id: 'regionPop', name: 'Region pop', type: 'rollup', settings: { rollup: { relationId: 'region', propertyId: 'pop', operation: 'sum' } } },
    { id: 'clock', name: 'Clock', type: 'formula', settings: { formula: { expression: 'dateAdd(now(), 1, "days")', resultType: 'date' } } },
  ],
});
const companies = (
  await owner.mutation(api.databases.rowsAdd, {
    databaseId: b,
    rows: [
      { title: 'Acme', amount: 3, founded: { start: '2020-01-02' }, active: true, tier: 'o1', region: ['North'] },
      { title: 'Bee', amount: 0.1, founded: { start: '2019-05-06T10:00:00Z' }, active: false, tier: 'o2', region: ['North', 'South'] },
      { title: 'Cee', amount: 0.2, active: true, region: ['Smith', 'John'] },
      { title: 'Twin', amount: -4 },
      { title: 'Twin', amount: 5 },
      { title: 'Gone', amount: 100 },
    ],
  })
).ids;
await t.run(async (ctx) => ctx.db.patch(companies[5], { archived: true }));
// A: leads, with a two-way and a one-way relation to companies, every rollup and formulas over both.
const a = await owner.mutation(api.databases.create, { workspaceId, name: 'Leads' });
const rollup = (id: string, operation: string, propertyId?: string) => ({
  id,
  name: `R ${id}`,
  type: 'rollup',
  settings: { rollup: { relationId: 'company', operation, ...(propertyId ? { propertyId } : {}) } },
});
const formula = (id: string, expression: string, resultType: string) => ({ id, name: `F ${id}`, type: 'formula', settings: { formula: { expression, resultType } } });
await owner.mutation(api.databases.properties, {
  databaseId: a,
  properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'score', name: 'Score', type: 'number' },
    { id: 'company', name: 'Company', type: 'relation', settings: { relation: { databaseId: b } } },
    { id: 'oneway', name: 'One way', type: 'relation', settings: { relation: { databaseId: b, twoWay: false } } },
    rollup('rcount', 'count'),
    rollup('rvalues', 'count_values', 'amount'),
    rollup('rsum', 'sum', 'amount'),
    rollup('ravg', 'average', 'amount'),
    rollup('rmin', 'min', 'amount'),
    rollup('rmax', 'max', 'amount'),
    rollup('rpct', 'percent_checked', 'active'),
    rollup('rearly', 'earliest', 'founded'),
    rollup('rlate', 'latest', 'founded'),
    rollup('rpop', 'sum', 'regionPop'),
    formula('ftotal', 'sum(prop("Company").prop("Amount")) * 2', 'number'),
    formula('flabel', 'prop("Name") + " " + format(prop("F ftotal"))', 'text'),
    formula('ftiers', 'format(prop("Company").prop("Tier"))', 'text'),
    formula('fdiv', 'prop("Score") / prop("R rsum")', 'number'),
    formula('fbad', 'prop("Name") * 2', 'number'),
    formula('fwhen', 'prop("R rearly")', 'date'),
    formula('fcheck', 'prop("R rpct") > 0.5', 'checkbox'),
  ],
});
const leads = (
  await owner.mutation(api.databases.rowsAdd, {
    databaseId: a,
    rows: [
      { title: 'Lead one', score: 7, company: ['Acme', 'Bee'], oneway: ['Cee'] },
      { title: 'Lead two', score: 1, company: ['Cee'] },
      { title: 'Lead three', score: 2 },
      { title: 'Lead four', score: 3, company: [companies[3], companies[4]] },
    ],
  })
).ids;
// S: a database related to itself.
const s = await owner.mutation(api.databases.create, { workspaceId, name: 'People' });
await owner.mutation(api.databases.properties, {
  databaseId: s,
  properties: [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'manager', name: 'Manager', type: 'relation', settings: { relation: { databaseId: s } } },
  ],
});
const people = (await owner.mutation(api.databases.rowsAdd, { databaseId: s, rows: [{ title: 'Ada' }, { title: 'Bob' }] })).ids;
await owner.mutation(api.databases.rowsAdd, { databaseId: s, rows: [{ title: 'Cy', manager: ['Ada'] }] });

// A guest who can open leads but not companies: companies sit in a folder no one is let into.
const { display } = await owner.mutation(api.rooms.createCode, { workspaceId });
const guest = await signIn('Guest');
await guest.mutation(api.rooms.enter, { code: display });
const projectId = await owner.mutation(api.projects.create, { workspaceId, name: 'Private' });
const folderId = await owner.mutation(api.folders.create, { projectId, name: 'Hidden' });
await owner.mutation(api.folders.setAccess, { folderId, members: [] });
await t.run(async (ctx) => ctx.db.patch(b, { projectId, folderId }));

const members = await t.run(async (ctx) => ctx.db.query('members').collect());
const me = members.find((m: any) => m.role === 'owner');
const visitor = members.find((m: any) => m !== me && m.workspaceId === workspaceId);
const start = await documents();

// ---------------------------------------------------------------- reads
const A = await get(a);
const B = await get(b);
const S = await get(s);
const leadRows = await rowsOf(a);
const plain = leadRows.map((r: any) => ({ ...r }));
await read('computedRelations', [A.properties], () => computed.computedRelations(A.properties));
await read('computedRelations', [B.properties], () => computed.computedRelations(B.properties));
for (const request of [
  { sorts: [{ propertyId: 'rsum', direction: 'asc' }, { propertyId: 'title', direction: 'desc' }] },
  { filters: { op: 'and', filters: [{ propertyId: 'ftotal', op: 'gt', value: 1 }, { op: 'or', filters: [{ propertyId: 'flabel', op: 'contains', value: 'x' }] }] }, groupBy: 'rcount' },
  { totals: { ravg: 'sum', score: 'sum', fbad: 'count' } },
  {},
])
  await read('computedReferences', [A.properties, request], () => computed.computedReferences(A.properties, request as any));
const rollupCases: [string, any[], number, string?][] = [
  ['count', [2, null, 4], 3], ['count_values', [2, null, 4, '', []], 5], ['sum', [2, null, 4], 3], ['sum', [], 0], ['sum', [0.1, 0.2], 2],
  ['average', [2, null, 4], 3], ['average', [], 0], ['average', [1, 2], 2], ['min', [2, null, -4], 3], ['max', [2, null, 4], 3],
  ['min', [], 0], ['sum', [1, 'x'], 2], ['sum', [true], 1], ['percent_checked', [true, false, true], 3], ['percent_checked', [], 0],
  ['percent_checked', [true, null], 2], ['earliest', [{ start: '2026-10-02' }, { start: '2026-10-01' }], 2],
  ['latest', [{ start: '2026-10-02' }, { start: '2026-10-01T23:00:00-05:00' }], 2], ['earliest', [1760000000000, '2026-01-01'], 2],
  ['latest', [{ end: '2026-01-01' }, { start: '2025-01-01' }], 2], ['earliest', [], 0], ['earliest', [null, ''], 2], ['latest', [8.64e15 + 1], 1],
  ['median', [1], 1], ['sum', [1e308, 1e308], 2],
];
for (const [operation, values, count] of rollupCases) {
  const p = { id: 'r', name: 'R', type: 'rollup', settings: { rollup: { relationId: 'rel', operation } } };
  await read('rollupValue', [p, values, count], () => computed.rollupValue(p as any, values, count));
}
await read('computeRows', [me, A, plain], (ctx) => computed.computeRows(ctx, me, A, plain));
await read('computeRows', [null, A, plain], (ctx) => computed.computeRows(ctx, null, A, plain));
await read('computeRows', [visitor, A, plain], (ctx) => computed.computeRows(ctx, visitor, A, plain));
await read('computeRows', [me, S, await rowsOf(s)], async (ctx) => computed.computeRows(ctx, me, S, await rowsOf(s)));
const cyclic = { ...A, properties: [...A.properties, formula('loop1', 'prop("F loop2") + 1', 'number'), formula('loop2', 'prop("F loop1")', 'number'), formula('miss', 'prop("Nope")', 'text'), formula('parse', '1 +', 'number'), { id: 'rgone', name: 'R gone', type: 'rollup', settings: { rollup: { relationId: 'nothing', operation: 'count' } } }] };
await read('computeRows', [me, cyclic, plain.slice(0, 2)], (ctx) => computed.computeRows(ctx, me, cyclic, plain.slice(0, 2)));
for (const who of [me, visitor])
  await read('relationRows', [who, A, plain], (ctx) => relations.relationRows(ctx, who, A, structuredClone(plain)));
await read('relationRows', [me, S, await rowsOf(s)], async (ctx) => relations.relationRows(ctx, me, S, await rowsOf(s)));
const company = A.properties.filter((p: any) => p.id === 'company');
const region = B.properties.filter((p: any) => p.id === 'region');
for (const [who, properties, input, before] of [
  [me, company, { company: ['Acme'] }, {}],
  [me, company, { company: [companies[1], 'Acme', 'Acme'] }, {}],
  [me, company, { company: ['Twin'] }, {}],
  [me, company, { company: ['Gone'] }, {}],
  [me, company, { company: [companies[5]] }, {}],
  [me, company, { company: ['Nobody'] }, {}],
  [me, company, { company: [leads[0]] }, {}],
  [me, company, { company: 'Acme' }, {}],
  [me, company, { company: [1] }, {}],
  [me, company, { company: Array(201).fill('Acme') }, {}],
  [me, company, { company: null, title: 'x' }, {}],
  [me, company, { title: 'x' }, {}],
  [me, company, { company: [] }, {}],
  [me, region, { region: ['Smith', 'John'] }, {}],
  [me, region, { region: ['Smith', 'John', 'North'] }, {}],
  [me, region, { region: ['North', 'Nowhere'] }, {}],
  [visitor, company, { company: ['Acme'] }, {}],
  [visitor, company, { company: [companies[0]] }, { company: [companies[0], companies[1]] }],
  [visitor, company, { company: [] }, { company: [companies[0]] }],
] as const) {
  await read('resolveRelations', [who, properties, input, before], (ctx) => relations.resolveRelations(ctx, who as any, properties as any, input as any, before as any));
}
for (const [who, input] of [
  [me, { company: ['Acme', companies[5], 'Nobody', 7, companies[0]], title: 'Kept' }],
  [visitor, { company: ['Acme'], title: 'Kept' }],
  [me, { company: 'Acme' }],
] as const)
  await read('presetRelations', [who, A.properties, input], (ctx) => relations.presetRelations(ctx, who as any, A.properties, input as any));
for (const filter of [
  { propertyId: 'company', op: 'contains', value: 'Acme' },
  { propertyId: 'company', op: 'not_contains', value: companies[1] },
  { propertyId: 'company', op: 'equals', value: ['Acme', 'Bee'] },
  { propertyId: 'company', op: 'not_equals', value: [] },
  { propertyId: 'company', op: 'equals', value: 'Acme' },
  { propertyId: 'company', op: 'empty' },
  { propertyId: 'score', op: 'gt', value: 1 },
  { op: 'or', filters: [{ propertyId: 'company', op: 'contains', value: 'Bee' }, { propertyId: 'nope', op: 'empty' }] },
  { propertyId: 'company', op: 'contains', value: 'Twin' },
])
  await read('resolveRelationFilters', [me, A.properties, filter], (ctx) => relations.resolveRelationFilters(ctx, me, A.properties, filter as any));
await read('resolveRelationFilters', [visitor, A.properties, { propertyId: 'company', op: 'contains', value: 'Acme' }], (ctx) =>
  relations.resolveRelationFilters(ctx, visitor, A.properties, { propertyId: 'company', op: 'contains', value: 'Acme' } as any));
for (const database of [A, B, { ...A, storedComputed: ['rpop', 'rsum'] }, { ...A, storedComputed: ['flabel'] }, { ...B, storedComputed: ['clock'] }, { ...A, storedComputed: ['fwhen', 'missing'] }])
  await read('readsClock', [database], (ctx) => computed.readsClock(ctx, database));
for (const [who, ids, requireStored] of [
  [me, ['rsum', 'ftotal'], false],
  [me, ['rsum'], true],
  [visitor, ['rsum'], false],
  [visitor, ['flabel'], false],
  [visitor, ['fbad'], true],
  [me, [], true],
] as const)
  await read('assertComputedVisible', [who, A, ids, requireStored], (ctx) => computed.assertComputedVisible(ctx, who as any, A, [...ids], requireStored));
const validate = async (who: any, database: any) =>
  read('validateComputed', [who, database], async (ctx) => {
    const copy = structuredClone(database);
    await computed.validateComputed(ctx, who, copy);
    return copy;
  });
await validate(me, A);
await validate(visitor, A);
const renamed = structuredClone(A);
renamed.properties.find((p: any) => p.id === 'score').name = 'Points';
await validate(me, renamed);
const broken = (extra: any) => ({ ...A, properties: [...A.properties, extra] });
await validate(me, broken(rollup('bad1', 'sum', 'title')));
await validate(me, broken(rollup('bad2', 'earliest', 'amount')));
await validate(me, broken(rollup('bad3', 'percent_checked', 'amount')));
await validate(me, broken(rollup('bad4', 'sum')));
await validate(me, broken(rollup('ok5', 'earliest', 'founded')));
await validate(me, broken(formula('bad6', 'prop("Nope")', 'text')));
await validate(me, broken(formula('bad7', 'prop("Company").prop("Nope")', 'text')));
await validate(me, broken(formula('bad8', 'prop("Score").prop("Nope")', 'text')));
await validate(me, { ...A, properties: [...A.properties, formula('l1', 'prop("F l2")', 'number'), formula('l2', 'prop("F l1")', 'number')] });
// Postgres gives the rows in no set order: by id, as the Rust test sorts them.
const byId = (rows: any[]) => rows.sort((x, y) => (x._id < y._id ? -1 : x._id > y._id ? 1 : 0));
await read('databaseDependents', [[companies[0]]], async () => byId(await databaseDependents([companies[0]])));
await read('databaseDependents', [[regions[0], companies[3]]], async () => byId(await databaseDependents([regions[0], companies[3]])));
await read('databaseDependents', [[]], () => databaseDependents([]));
// The relation picker's queries (convex/databaseRelations.ts), as the member's person calls them.
const asked = async (fn: 'targets' | 'pick', who: any, as: any, args: any) => {
  const c: any = { fn, args: [who, args] };
  try {
    c.ok = (await as.query(api.databaseRelations[fn], args)) ?? null;
  } catch (e) {
    c.error = errorOf(e);
  }
  cases.push(c);
};
for (const [who, as] of [[me, owner], [visitor, guest]] as const) {
  await asked('targets', who, as, { databaseId: a });
  await asked('targets', who, as, { databaseId: b });
  await asked('pick', who, as, { databaseId: b });
  await asked('pick', who, as, { databaseId: b, search: 'twin' });
  await asked('pick', who, as, { databaseId: c, search: 'Smith' });
  await asked('pick', who, as, { databaseId: a });
}

// ---------------------------------------------------------------- writes, in order
const fresh = async (id: string) => get(id);
await write('storeComputed', [A, ['rsum', 'ftotal', 'title', 'nope']], async (ctx) => computed.storeComputed(ctx, A, ['rsum', 'ftotal', 'title', 'nope']));
{
  const database = await fresh(a);
  await write('storeComputed', [database, ['rsum']], async (ctx) => computed.storeComputed(ctx, database, ['rsum']));
}
{
  // Bee's amount changes; the leads that sum it are stored again.
  const bee = await fresh(companies[1]);
  const values = { ...bee.values, amount: 41 };
  await write('patch', [companies[1], { values }], async (ctx) => ctx.db.patch(companies[1], { values }));
  await write('refreshComputed', [[companies[1]]], async (ctx) => computed.refreshComputed(ctx, [companies[1]]));
  await write('refreshComputed', [[regions[0]]], async (ctx) => computed.refreshComputed(ctx, [regions[0]]));
}
{
  // Lead three links to Twin (the first): the row is written, then its relations are synced.
  const row = await fresh(leads[2]);
  const after = { ...row.values, company: [companies[3]] };
  await write('syncRelations', [me, A, leads[2], row.values, after, 'batch-link'], async (ctx) => {
    await ctx.db.patch(leads[2], { values: after });
    return relations.syncRelations(ctx, me, A, leads[2], row.values, after, 'batch-link');
  });
  const again = await fresh(leads[0]);
  const fewer = { ...again.values, company: [companies[1]], oneway: [] };
  await write('syncRelations', [me, A, leads[0], again.values, fewer, 'batch-unlink'], async (ctx) => {
    await ctx.db.patch(leads[0], { values: fewer });
    return relations.syncRelations(ctx, me, A, leads[0], again.values, fewer, 'batch-unlink');
  });
}
await write('clearIncoming', [me, companies[3], 'batch-clear', b], async (ctx) => relations.clearIncoming(ctx, me, companies[3], 'batch-clear', b));
{
  const database = await fresh(a);
  const request = { sorts: [{ propertyId: 'flabel', direction: 'asc' }], filters: { propertyId: 'rcount', op: 'gt', value: 0 } };
  await write('prepareLocalComputed', [me, database, request], async (ctx) => computed.prepareLocalComputed(ctx, me, database, request as any));
  await write('prepareLocalComputed', [visitor, database, request], async (ctx) => computed.prepareLocalComputed(ctx, visitor, database, request as any));
}
await write('syncStoredComputed', [a], async (ctx) => computed.syncStoredComputed(ctx, a));
{
  const database = await fresh(b);
  await write('storeComputed', [database, ['clock']], async (ctx) => computed.storeComputed(ctx, database, ['clock']));
}
await write('refreshDatabaseComputed', [a], async (ctx) => computed.refreshDatabaseComputed(ctx, a));
{
  const database = await fresh(a);
  const next = [...database.properties, { id: 'toRegion', name: 'To region', type: 'relation', settings: { relation: { databaseId: c } } }, { id: 'oneRegion', name: 'One region', type: 'relation', settings: { relation: { databaseId: c, twoWay: false } } }];
  await write('prepareRelations', [me, database, next], async (ctx) => relations.prepareRelations(ctx, me, database, next));
  const moved = database.properties.map((p: any) => (p.id === 'company' ? { ...p, settings: { relation: { databaseId: c } } } : p));
  await write('prepareRelations', [me, database, moved], async (ctx) => relations.prepareRelations(ctx, me, database, moved));
  const paired = [...database.properties, { id: 'pp', name: 'Pp', type: 'relation', settings: { relation: { databaseId: c, pairedPropertyId: 'x' } } }];
  await write('prepareRelations', [me, database, paired], async (ctx) => relations.prepareRelations(ctx, me, database, paired));
  const hidden = [...database.properties, { id: 'hid', name: 'Hid', type: 'relation', settings: { relation: { databaseId: b } } }];
  await write('prepareRelations', [visitor, database, hidden], async (ctx) => relations.prepareRelations(ctx, visitor, database, hidden));
  const selfish = await fresh(s);
  const self = [...selfish.properties, { id: 'mentor', name: 'Mentor', type: 'relation', settings: { relation: { databaseId: s } } }];
  await write('prepareRelations', [me, selfish, self], async (ctx) => relations.prepareRelations(ctx, me, selfish, self));
}
{
  // Removing the two-way relation to companies empties its cells and takes its pair out of companies.
  const database = await fresh(a);
  const left = database.properties.filter((p: any) => !['company', 'rcount', 'rvalues', 'rsum', 'ravg', 'rmin', 'rmax', 'rpct', 'rearly', 'rlate', 'rpop', 'ftotal', 'flabel', 'ftiers', 'fdiv', 'fwhen', 'fcheck'].includes(p.id));
  await write('removeRelations', [me, database, left], async (ctx) => relations.removeRelations(ctx, me, database, left));
  const selfish = await fresh(s);
  const noManager = selfish.properties.filter((p: any) => p.id !== 'manager');
  await write('removeRelations', [me, selfish, noManager], async (ctx) => relations.removeRelations(ctx, me, selfish, noManager));
}
await write('refreshInsertedComputed', [await fresh(b), await rowsOf(b)], async (ctx) => computed.refreshInsertedComputed(ctx, await ctx.db.get(b), await rowsOf(b)));

const pack = (docs: Map<string, { tbl: string; doc: any }>) =>
  [...docs.values()].filter((d) => !d.tbl.startsWith('_')).map((d) => ({ table: d.tbl, doc: d.doc }));
const out = { ranAt, identities: Object.fromEntries((await t.run(async (ctx) => ctx.db.query('users').collect())).map((u: any) => [u._id, u.tokenIdentifier])), documents: pack(start), cases };
// JSON has no Infinity, NaN or -0, and would write an overflowing rollup as null. They are written the way the
// backend sends them: { $float: the double's eight bytes, little-endian, in base64 }.
const asSent = (_key: string, value: unknown) => {
  if (typeof value !== 'number' || (Number.isFinite(value) && !Object.is(value, -0))) return value;
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleLE(value);
  return { $float: bytes.toString('base64') };
};
writeFileSync(new URL('../../crates/krnl-api/src/functions/relation_cases.json', import.meta.url), JSON.stringify(out, asSent));
console.log(`${cases.length} cases, ${cases.filter((c) => c.error).length} errors`);
await t.dispose();
await sql.end();
process.exit(0);

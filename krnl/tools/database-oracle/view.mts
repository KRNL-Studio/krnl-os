// The oracle for krnl-api's view evaluator (functions/database_query.rs): runs today's view query
// (hub/server/engine/databaseQuery.ts and runtime.ts databaseView) on a fixed set of rows in the test
// Postgres, and writes each request with its result to krnl/crates/krnl-api/src/functions/view_cases.json.
//
// Run from hub/: ./node_modules/.bin/tsx ../krnl/tools/database-oracle/view.mts
// It needs the test Postgres (hub/AGENTS.md), or ATLAS_TEST_DATABASE_URL, and makes and drops its own schema.
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { compileDatabaseView } from '../../../hub/server/engine/databaseQuery';
import { compareKeys, encodeCursor, rowKeys, stableSerialize } from '../../../hub/shared/databases';
import { searchText } from '../../../hub/convex/lib/databaseValues';

process.env.TZ = 'UTC';
// postgres.js is the hub's own dependency, so it is found from hub/.
const postgres = createRequire(new URL('../../../hub/package.json', import.meta.url))('postgres');
const sql = postgres(process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres', { max: 1, onnotice: () => {} });
const schema = `krnl_view_oracle_${process.pid}`;
const documents = `${schema}.documents`;

const id = (prefix: string, n: number) => `${prefix}${String(n).padStart(32 - prefix.length, '0')}`;
const databaseId = id('db', 1);
const otherId = id('db', 2);
const row = (n: number) => id('row', n);
const options = [
  { id: 'o0', name: 'Red', color: 'red' },
  { id: 'o1', name: 'amber', color: 'orange' },
  { id: 'o2', name: 'Blue', color: 'blue' },
];
const properties: any[] = [
  { id: 'title', name: 'Title', type: 'title' },
  { id: 'text', name: 'Text', type: 'text' },
  { id: 'num', name: 'Num', type: 'number' },
  { id: 'sel', name: 'Sel', type: 'select', settings: { options } },
  { id: 'multi', name: 'Multi', type: 'multi_select', settings: { options } },
  { id: 'stat', name: 'Stat', type: 'status', settings: { options } },
  { id: 'date', name: 'Date', type: 'date' },
  { id: 'person', name: 'Person', type: 'person' },
  { id: 'check', name: 'Check', type: 'checkbox' },
  { id: 'url', name: 'Url', type: 'url' },
  { id: 'email', name: 'Email', type: 'email' },
  { id: 'phone', name: 'Phone', type: 'phone' },
  { id: 'files', name: 'Files', type: 'files' },
  { id: 'ctime', name: 'Created', type: 'created_time' },
  { id: 'cby', name: 'Creator', type: 'created_by' },
  { id: 'etime', name: 'Edited', type: 'edited_time' },
  { id: 'eby', name: 'Editor', type: 'edited_by' },
  { id: 'uid', name: 'ID', type: 'unique_id' },
  { id: 'rel', name: 'Rel', type: 'relation', settings: { relation: { databaseId: otherId } } },
  { id: 'rsum', name: 'Rsum', type: 'rollup', settings: { rollup: { relationId: 'rel', operation: 'sum' } } },
  { id: 'rearly', name: 'Rearly', type: 'rollup', settings: { rollup: { relationId: 'rel', operation: 'earliest' } } },
  { id: 'ftext', name: 'Ftext', type: 'formula', settings: { formula: { expression: 'prop("Title")', resultType: 'text' } } },
  { id: 'fdate', name: 'Fdate', type: 'formula', settings: { formula: { expression: 'now()', resultType: 'date' } } },
  { id: 'fnum', name: 'Fnum', type: 'formula', settings: { formula: { expression: '1', resultType: 'number' } } },
  { id: 'fcheck', name: 'Fcheck', type: 'formula', settings: { formula: { expression: 'true', resultType: 'checkbox' } } },
];

// Each property's values, taken in turn by row number (a missing value is left out of the row). 13 is prime to
// every pool length, so every value turns up.
const missing = Symbol('missing');
const day = Date.parse('2026-10-09T00:00:00Z');
const pools: Record<string, any[]> = {
  title: ['Alpha', 'alpha', 'Beta', 'beta', 'Émile', 'Zed', '😀 smile', 'Alpha beta', 'a-b', 'ab', 'x'.repeat(230), 'Untitled'],
  text: ['hello world', 'Hello', 'HELLO there', '', 'x', 'İstanbul', 'ΣΟΦΟΣ', null, missing, 'y'.repeat(205)],
  num: [0, -1, 2.5, 10, 9, 100, 0.1, null, missing, 1e21, -0.5, 9],
  sel: ['o0', 'o1', 'o2', 'gone', null, missing, 'o1'],
  multi: [['o0'], ['o1', 'o0'], [], ['o2', 'gone'], null, missing, ['o0', 'o2'], ['o0']],
  stat: ['o2', 'o0', missing, 'o1', null, 'o0'],
  date: [
    { start: '2026-10-09' }, { start: '2026-10-08T23:30:00Z' }, { start: '2026-10-09T20:00:00+05:30' }, { start: '2026-10-10T01:00' },
    { start: '2026-10-01', end: '2026-10-20' }, { start: '2025-12-31' }, { start: '2026-11-07' }, { start: '2026-10-02', end: '2026-10-04' },
    null, missing, { start: '2026-10-09T00:00:00.500Z' }, { start: '2026-10-03', end: '2026-10-09T10:00:00Z' },
  ],
  person: [['m1'], ['m2', 'm1'], [], null, missing, ['m3'], ['m1']],
  check: [true, false, null, missing, true],
  url: ['https://a.co', 'http://b.co/x', missing, ''],
  email: ['a@b.co', 'Z@b.co', missing],
  phone: ['+91 12345', '12345', missing],
  files: [['f1'], ['f2', 'f1'], [], missing, ['f1']],
  ctime: [day, day - 3600000, day + 86399999, day - 86400000 * 3, day + 86400000 * 2, day - 1, day + 19800000, day - 86400000 * 40],
  cby: ['m1', 'm2', 'm3', missing],
  etime: [day + 3600000, day - 86400000, missing, day + 86400000 * 5],
  eby: ['m2', missing, 'm1'],
  uid: ['KOB-1', 'KOB-10', 'KOB-9', 'KOB-2'],
  rel: [[id('row', 901)], [], missing, [id('row', 902), id('row', 901)]],
  rsum: [3, 0, null, missing, -2.25, 3],
  rearly: [{ start: '2026-10-09' }, missing, { start: '2026-10-07T12:00:00Z' }, null],
  ftext: ['Alpha', 'beta', '', missing, 'Gamma'],
  fdate: [{ start: '2026-10-09T12:00:00.000Z' }, { start: '2026-10-08T00:00:00.000Z' }, missing],
  fnum: [1, 2, null, 0.5, missing],
  fcheck: [true, false, missing],
};
const labels = {
  sel: { o0: 'Red', o1: 'amber', o2: 'Blue' },
  stat: { o0: 'Red', o1: 'amber', o2: 'Blue' },
  multi: { o0: 'Red', o1: 'amber', o2: 'Blue' },
  person: { m1: 'Zed', m2: 'amy', m3: 'Bob' },
  cby: { m1: 'Zed', m2: 'amy', m3: 'Bob' },
  eby: { m1: 'Zed', m2: 'amy', m3: 'Bob' },
};

const stored: any[] = [];
const add = (n: number, databaseId: string, fields: Record<string, unknown>) => {
  const values: Record<string, unknown> = {};
  for (const [key, pool] of Object.entries(pools)) {
    const v = pool[(n * 13 + key.length * 3) % pool.length];
    if (v !== missing) values[key] = v;
  }
  const doc: Record<string, unknown> = {
    workspaceId: id('ws', 1), databaseId, values, order: n, createdBy: 'm1', editedBy: 'm1', editedAt: day, archived: false,
    sequence: n, searchText: searchText(properties, values as never), ...fields,
  };
  stored.push({ _id: row(n), _creationTime: 1760000000000 + n * 1000 + 0.25, ...doc });
};
for (let n = 1; n <= 30; n++) add(n, databaseId, n % 11 === 0 ? { order: n - 10.5 } : n === 17 ? { order: 3 } : {});
add(31, databaseId, { archived: true });
add(32, databaseId, { parentId: row(2), ancestors: [row(2)], hierarchyOrder: [2, 1] });
add(33, databaseId, { parentId: row(32), ancestors: [row(2), row(32)], hierarchyOrder: [2, 1, 1] });
add(34, databaseId, { parentId: row(32), ancestors: [row(2), row(32)], hierarchyOrder: [2, 1, 0.5] });
add(35, databaseId, { parentId: row(31), ancestors: [row(31)], hierarchyOrder: [31, 1] });
add(36, databaseId, { parentId: row(5), ancestors: [row(5)], hierarchyOrder: [5, 2], archived: true });
add(37, databaseId, { parentId: row(5), ancestors: [row(5)], hierarchyOrder: [5, 3] });
add(38, otherId, {});
add(39, otherId, { archived: true });

const requests: any[] = [];
const ask = (request: any) => requests.push(request);
const today = { today: '2026-10-09' };
ask({});
ask({ limit: 50 });
ask({ ...today, limit: 50, filters: { op: 'and', filters: [] } });
ask({ ...today, limit: 50, filters: { op: 'or', filters: [] } });
const leaf = (propertyId: string, op: string, value?: unknown) => ({ propertyId, op, ...(value === undefined ? {} : { value }) });
const ids = properties.map((p) => p.id);
for (const p of ids) for (const op of ['empty', 'not_empty']) ask({ ...today, limit: 50, filters: leaf(p, op) });
for (const p of ['sel', 'stat', 'multi', 'person', 'cby', 'eby']) for (const op of ['any_of', 'none_of']) {
  ask({ ...today, limit: 50, filters: leaf(p, op, ['o0']) });
  ask({ ...today, limit: 50, filters: leaf(p, op, ['m1', 'o2', 'gone']) });
}
for (const zone of [undefined, 'Asia/Kolkata', 'Etc/GMT+12'])
  for (const p of ['date', 'ctime', 'etime', 'rearly', 'fdate']) for (const [op, value] of [['within_past', 1], ['within_past', 3650], ['within_next', 2], ['before_today'], ['after_today'], ['is_today']] as const)
    ask({ ...today, ...(zone ? { timeZone: zone } : {}), limit: 50, filters: leaf(p, op, value) });
for (const p of ['title', 'text', 'url', 'uid', 'multi', 'person', 'files', 'ftext']) for (const value of ['al', 'HELLO', '', 'm1', 'İ', 'σοφ'])
  for (const op of ['contains', 'not_contains']) ask({ ...today, limit: 50, filters: leaf(p, op, value) });
for (const op of ['equals', 'not_equals', 'gt', 'gte', 'lt', 'lte']) {
  for (const value of [0, 2.5, null]) for (const p of ['num', 'rsum', 'fnum']) ask({ ...today, limit: 50, filters: leaf(p, op, value) });
  for (const value of ['alpha', 'b']) for (const p of ['title', 'ftext', 'text']) ask({ ...today, limit: 50, filters: leaf(p, op, value) });
  for (const value of [{ start: '2026-10-09' }, { start: '2026-10-08T23:30:00Z' }, { start: '2026-10-09T05:00:00+05:30' }, { start: '2026-10-10T01:00' }, null])
    for (const p of ['date', 'rearly', 'fdate']) ask({ ...today, limit: 50, filters: leaf(p, op, value) });
  for (const value of [true, null]) for (const p of ['check', 'fcheck']) ask({ ...today, limit: 50, filters: leaf(p, op, value) });
  for (const value of ['o1', null]) ask({ ...today, limit: 50, filters: leaf('sel', op, value) });
  for (const value of [['o1', 'o0'], []]) ask({ ...today, limit: 50, filters: leaf('multi', op, value) });
  for (const value of [day]) ask({ ...today, limit: 50, filters: leaf('ctime', op, value) });
  for (const value of ['m2']) ask({ ...today, limit: 50, filters: leaf('cby', op, value) });
}
ask({ ...today, limit: 50, filters: { op: 'or', filters: [leaf('num', 'gt', 5), leaf('check', 'equals', true)] } });
ask({ ...today, limit: 50, filters: { op: 'and', filters: [leaf('num', 'gt', 5), { op: 'or', filters: [leaf('text', 'contains', 'hel'), leaf('sel', 'empty')] }] } });
ask({ ...today, limit: 50, filters: { op: 'or', filters: [leaf('num', 'lt', 1), leaf('rsum', 'gt', 0)] } });
ask({ ...today, limit: 50, filters: { op: 'and', filters: [leaf('num', 'lt', 1), leaf('rsum', 'not_equals', 3)] } });
ask({ ...today, limit: 50, filters: leaf('num', 'contains', 'a') });
ask({ ...today, limit: 50, filters: leaf('missing', 'empty') });
for (const p of ids) for (const direction of ['asc', 'desc']) ask({ limit: 50, labels, sorts: [{ propertyId: p, direction }] });
for (const p of ['sel', 'person', 'multi', 'cby']) ask({ limit: 50, sorts: [{ propertyId: p, direction: 'asc' }] });
ask({ limit: 50, labels, sorts: [{ propertyId: 'sel', direction: 'desc' }, { propertyId: 'num', direction: 'asc' }, { propertyId: 'title', direction: 'desc' }] });
ask({ limit: 50, sorts: [{ propertyId: 'check', direction: 'asc' }, { propertyId: 'date', direction: 'desc' }] });
for (const p of ids) ask({ limit: 50, groupBy: p });
ask({ limit: 50, groupBy: 'title', filters: leaf('num', 'gt', 0), totals: { num: 'sum', title: 'count' } });
for (const p of ids) ask({ limit: 1, totals: { [p]: 'count' } });
for (const op of ['sum', 'average', 'min', 'max']) ask({ limit: 1, totals: { num: op, rsum: op, fnum: op } });
ask({ limit: 1, totals: { title: 'sum' } });
for (const search of ['alpha', 'hel', 'zzz', '', '😀', 'smile beta', 'a b', 'émile']) ask({ limit: 50, search });
ask({ limit: 50, search: 'alpha', sorts: [{ propertyId: 'num', direction: 'desc' }], filters: leaf('num', 'not_empty') });
for (const dateRange of [
  { propertyId: 'date', start: '2026-10-01', end: '2026-10-09' },
  { propertyId: 'date', start: '2026-10-09', end: '2026-10-09' },
  { propertyId: 'date', endPropertyId: 'fdate', start: '2026-10-08', end: '2026-10-08' },
  { propertyId: 'fdate', start: '2026-10-08', end: '2026-10-31' },
  { propertyId: 'date', start: '2026-10-10', end: '2026-10-09' },
  { propertyId: 'num', start: '2026-10-01', end: '2026-10-09' },
  { propertyId: 'date', endPropertyId: 'num', start: '2026-10-01', end: '2026-10-09' },
  { propertyId: 'date', start: '2026-10-1', end: '2026-10-09' },
  { propertyId: 'date', start: 20261001, end: '2026-10-09' },
]) ask({ limit: 50, dateRange });
ask({ limit: 50, rowIds: [row(3), row(5), row(31), row(38), row(99)] });
ask({ limit: 50, rowIds: [] });
for (const rowIds of [['short'], 'x', [3], Array(501).fill(row(1))]) ask({ limit: 50, rowIds });
for (const limit of [0, 501, 1.5, null, '5', 500, 1]) ask({ limit });
for (const cursor of ['garbage', '', 'e30', 'bnVsbA', encodeCursor('nope', [1, row(1)])]) ask({ limit: 5, cursor });
ask({ limit: 5, cursor: encodeCursor('', []) });
ask({ ...today, limit: 50, filters: leaf('num', 'gt', 'x') });
ask({ filters: leaf('text', 'equals', 'a\0b') });
ask({ filters: leaf('multi', 'any_of', ['o0\0x']) });
ask({ filters: leaf('files', 'not_contains', 'f\0x') });
ask({ filters: { op: 'or', filters: [{ op: 'and', filters: [] }, leaf('text', 'equals', '\0')] } });
ask({ filters: { op: 'or', filters: [leaf('text', 'equals', '\0'), { op: 'and', filters: [] }] } });
ask({ filters: { op: 'and', filters: [{ op: 'or', filters: [] }, leaf('text', 'equals', '\0')] } });
ask({ filters: { op: 'and', filters: [leaf('text', 'equals', '\0'), { op: 'or', filters: [] }] } });
ask({ filters: leaf('text', 'equals', 'a\\u0000b') });
ask({ ...today, limit: 50, today: '2026-02-30' });
// Nested views: roots with their children, and children that match without their parents.
ask({ nested: true, limit: 50 });
ask({ nested: true, limit: 50, filters: leaf('num', 'gt', 50) });
ask({ nested: true, limit: 50, filters: leaf('title', 'equals', 'Beta') });
ask({ nested: true, limit: 50, labels, sorts: [{ propertyId: 'sel', direction: 'desc' }] });
ask({ nested: true, limit: 50, sorts: [{ propertyId: 'num', direction: 'asc' }] });
ask({ nested: true, limit: 50, groupBy: 'sel', totals: { num: 'sum' } });

// Pages: each request again, a few rows at a time, following the cursor to the end.
const paged = [
  { limit: 4 },
  { limit: 7, labels, sorts: [{ propertyId: 'sel', direction: 'asc' }] },
  { limit: 6, sorts: [{ propertyId: 'num', direction: 'desc' }] },
  { limit: 5, sorts: [{ propertyId: 'date', direction: 'asc' }, { propertyId: 'title', direction: 'desc' }] },
  { limit: 5, sorts: [{ propertyId: 'check', direction: 'desc' }] },
  { limit: 5, sorts: [{ propertyId: 'files', direction: 'asc' }] },
  { limit: 6, nested: true },
  { limit: 6, nested: true, sorts: [{ propertyId: 'num', direction: 'desc' }] },
];

async function view(request: any) {
  const query = compileDatabaseView(databaseId, properties, request, documents);
  const result = (await sql.unsafe(query.text, query.values as never[]))[0] as any;
  // TS: hub/server/engine/runtime.ts:299-337, the rest of databaseView, on this schema.
  const more = result.rows.length > query.limit;
  result.rows = result.rows.slice(0, query.limit);
  result.groupsTruncated = Number(result.groupsTotal) > 200;
  result.groupsTotal = Number(result.groupsTotal);
  const keys = result.rows[result.rows.length - 1]?.__keys;
  result.cursor = more ? Buffer.from(JSON.stringify({ fingerprint: query.fingerprint, keys })).toString('base64url') : null;
  for (const row of result.rows) { if (request.nested) row.nestedKeys = row.__keys; delete row.__keys; }
  if (request.nested && result.rows.length) {
    const ids = [...new Set(result.rows.flatMap((r: any) => r.ancestors ?? []))];
    const selected = new Set(result.rows.map((r: any) => r._id));
    const context = ids.filter((id) => !selected.has(id));
    if (context.length) {
      const parents = await sql.unsafe(`select id as "_id", creation_time as "_creationTime", doc from ${documents} where tbl = 'databaseRows' and doc->>'databaseId' = $1 and doc->'archived' = 'false'::jsonb and id = any($2::text[])`, [databaseId, context]);
      result.rows.push(...parents.map((r: any) => ({ ...r.doc, _id: r._id, _creationTime: r._creationTime, contextOnly: true })));
    }
    for (const row of result.rows.filter((r: any) => r.contextOnly)) {
      const source = result.rows.find((r: any) => !r.contextOnly && r.ancestors?.includes(row._id));
      if (source?.nestedKeys) row.nestedKeys = [...source.nestedKeys.slice(0, -2), row.hierarchyOrder ?? [row.order], row._id];
    }
    if (context.length) result.rows.sort((a: any, b: any) => compareKeys(rowKeys(a, request), rowKeys(b, request), request));
    const parents = await sql.unsafe(`select distinct doc->>'parentId' as id from ${documents} where tbl = 'databaseRows' and doc->'databaseId' = to_jsonb($1::text) and doc->'archived' = 'false'::jsonb and doc->'parentId' = any(array(select to_jsonb(id) from unnest($2::text[]) id))`, [databaseId, result.rows.map((r: any) => r._id)]);
    const hasChildren = new Set(parents.map((r: any) => r.id));
    for (const row of result.rows) row.hasChildren = hasChildren.has(row._id);
  }
  result.fingerprint = query.fingerprint;
  // A row is its stored document and what the view adds to it. Only the additions are written down.
  const extras = ['sortKeys', 'nestedKeys', 'hasChildren', 'contextOnly'];
  result.rows = result.rows.map((r: any) => {
    const doc = stored.find((s) => s._id === r._id);
    const plain = Object.fromEntries(Object.entries(r).filter(([k]) => !extras.includes(k)));
    if (stableSerialize(plain) !== stableSerialize(doc)) throw new Error(`row ${r._id} is not its stored document`);
    // A flat view without sorts keys its rows by order and id, so those keys are left out, and such a row is its id.
    const plainKeys = !request.nested && !request.sorts?.length && stableSerialize(r.sortKeys) === stableSerialize([doc.order, doc._id]);
    const added = Object.entries(r).filter(([k]) => extras.includes(k) && !(plainKeys && k === 'sortKeys'));
    return added.length ? Object.fromEntries([['_id', r._id], ...added]) : r._id;
  });
  return result;
}

const cases: any[] = [];
const record = async (request: any) => {
  try {
    const ok = await view(request);
    cases.push({ request, ok });
    return ok;
  } catch (e) {
    cases.push({ request, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
};
try {
  await sql.unsafe(`create schema ${schema}`);
  await sql.unsafe(`create table ${documents} (id text primary key, tbl text not null, creation_time double precision not null, doc jsonb not null)`);
  for (const { _id, _creationTime, ...doc } of stored)
    await sql.unsafe(`insert into ${documents} values ($1, 'databaseRows', $2, $3::text::jsonb)`, [_id, _creationTime, JSON.stringify(doc)]);
  for (const request of requests) await record(request);
  for (const first of paged) {
    let request: any = first;
    for (let page = 0; page < 20; page++) {
      const result = await record(request);
      if (!result?.cursor) break;
      request = { ...first, cursor: result.cursor };
    }
  }
  // A cursor from one request, given to another, and one whose keys have the wrong types.
  const page = (await view({ limit: 2, sorts: [{ propertyId: 'num', direction: 'asc' }] })).cursor;
  await record({ limit: 2, cursor: page });
  const fingerprint = JSON.parse(Buffer.from(page, 'base64url').toString()).fingerprint;
  for (const keys of [['x', row(1)], [1, 2], [null, row(1)], [1], [1, row(1), 3]])
    await record({ limit: 2, sorts: [{ propertyId: 'num', direction: 'asc' }], cursor: encodeCursor(fingerprint, keys as never) });
} finally {
  await sql.unsafe(`drop schema if exists ${schema} cascade`);
  await sql.end();
}

const destination = new URL('../../crates/krnl-api/src/functions/view_cases.json', import.meta.url);
const line = (v: unknown) => `    ${JSON.stringify(v)}`;
writeFileSync(destination, `{\n  "databaseId": ${JSON.stringify(databaseId)},\n  "properties": [\n${properties.map(line).join(',\n')}\n  ],\n  "rows": [\n${stored.map(line).join(',\n')}\n  ],\n  "cases": [\n${cases.map(line).join(',\n')}\n  ]\n}\n`);
console.log(JSON.stringify({ cases: cases.length, errors: cases.filter((c) => c.error).length }));

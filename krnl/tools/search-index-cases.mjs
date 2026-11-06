#!/usr/bin/env node
// Test cases for krnl-store's search.rs, answered by a real Postgres running today's engine's SQL.
//
//   node krnl/tools/search-index-cases.mjs [DOCS] [SEARCHES] [SEED] > krnl/crates/krnl-store/src/search_cases.json
//
// Makes DOCS seeded random messages (an id, a creation time, and a body, workspaceId and channelId
// that are sometimes missing, null or a number), then SEARCHES seeded searches of them, each with
// some equality filters, sometimes a `.take(n)` and sometimes a `.filter()` after the search. Each
// search runs the SQL hub/server/engine/runtime.ts fillStream runs for withSearchIndex, built by
// copies of sql.ts's own functions, on a CTE holding the documents (read-only: only SELECTs), and
// then applies the `.filter()` and `.take(n)` as nextMatch does. Prints JSON:
//   {"docs": [[id, creationTime, fields], ...],
//    "searches": [[text, [[field, value], ...], take, filter, [id, ...]], ...]}
// A filter value {"$undefined": null} is `undefined`, as the engine's wire format writes it. The
// `.filter()`, when there is one, keeps rows whose `n` is even. The same arguments give the same file.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const hubRequire = createRequire(join(here, '../../hub/package.json'));
const postgres = hubRequire('postgres');
const { convexToJson } = hubRequire('convex/values');
const PG_URL = process.env.TEXT_SEARCH_PG_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';

const docCount = Number(process.argv[2] ?? 400);
const searchCount = Number(process.argv[3] ?? 400);
const seed = Number(process.argv[4] ?? 20261106);
if (![docCount, searchCount, seed].every(Number.isInteger) || docCount < 1 || searchCount < 1) {
  console.error('usage: node krnl/tools/search-index-cases.mjs [DOCS] [SEARCHES] [SEED]');
  process.exit(2);
}

// Copied from hub/server/engine/sql.ts (quoteLit, fieldExpr, textExpr, SEARCH_INDEX_CHARS, tsvExpr,
// jsonParam, Params, compare, tsQuery) so the SQL is the engine's own.
const quoteLit = (s) => `'${s.replace(/'/g, "''")}'`;
function fieldExpr(path) {
  if (path === '_id') return 'id';
  if (path === '_creationTime') return 'creation_time';
  return 'doc' + path.split('.').map((p) => `->${quoteLit(p)}`).join('');
}
const textExpr = (path) =>
  `coalesce(doc${path.split('.').map((p, i, a) => (i === a.length - 1 ? `->>${quoteLit(p)}` : `->${quoteLit(p)}`)).join('')}, '')`;
const SEARCH_INDEX_CHARS = 100_000;
const tsvExpr = (path) => `to_tsvector('simple', left(${textExpr(path)}, ${SEARCH_INDEX_CHARS}))`;
const jsonParam = (v) => JSON.stringify(convexToJson(v));
class Params {
  values = [];
  add(v) {
    this.values.push(v);
    return `$${this.values.length}`;
  }
}
function compare(p, path, op, value) {
  const e = fieldExpr(path);
  const typed = (v) => (path === '_creationTime' ? `${p.add(v)}::float8` : path === '_id' ? `${p.add(v)}::text` : `${p.add(jsonParam(v))}::text::jsonb`);
  if (value === undefined) {
    if (op === '=') return `${e} is null`;
    if (op === '>=' || op === '<=') return op === '>=' ? 'true' : `${e} is null`;
    if (op === '>') return `${e} is not null`;
    return 'false';
  }
  if (op === '<' || op === '<=') return `(${e} ${op} ${typed(value)} or ${e} is null)`;
  return `${e} ${op} ${typed(value)}`;
}
function tsQuery(text) {
  const terms = (text.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? []).slice(0, 16);
  if (!terms.length) return null;
  return terms.map((t) => `${t}:*`).join(' | ');
}

// mulberry32: small, seedable, the same everywhere.
function rng32(a) {
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = rng32(seed);
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const chance = (p) => rand() < p;

// Words that share prefixes, so searches as you type find many rows of equal and unequal rank.
const words = [
  'ship', 'ships', 'shipping', 'shipped', 'shirt', 'shift', 'she', 'release', 'released', 'relay', 'relationship', 'rel',
  'monday', 'friday', 'fri', 'free', 'freeze', 'the', 'a', 'an', 'and', 'it', 'is', 'to', 'on', 'of', 'board', 'boards',
  'issue', 'issues', 'doc', 'docs', 'docker', 'search', 'searching', 'sea', 'index', 'indexes', 'krnl', 'atlas', 'agent',
  'café', 'Cafe', 'CAFÉ', 'naïve', 'straße', 'STRASSE', 'москва', 'Москва', '中文', '日本語', 'σοφία', 'ΣΊΣΥΦΟΣ', 'ǅemal',
  'foo-bar', 'e-mail', 'co-op', 'rohit@example.com', 'https://krnl.dev/docs/search', 'example.com', 'v1.2.3', '42',
  '3.14', '-7', '2024-01-15', '_private', 'snake_case', 'a1b2', '😀', 'x²', '½', '<b>bold</b>', '&amp;', 'C:\\Users\\x',
  "it's", 'don\'t', '"quoted"', 'back\\slash',
];
const sentence = (n) => Array.from({ length: n }, () => (chance(0.15) ? pick(words).toUpperCase() : pick(words))).join(pick([' ', ' ', ' ', ', ', '. ', '\n']));

function bodyFor(i) {
  // The cut at 100 000 characters, not bytes: 'aé ' is 3 characters and 4 bytes, so 'zebra'
  // starts at character 99 996 and only 'zebr' is indexed.
  if (i === 7) return 'aé '.repeat(33332) + 'zebra';
  const r = rand();
  if (r < 0.04) return undefined;
  if (r < 0.07) return null;
  if (r < 0.09) return '';
  if (r < 0.15) return pick(words);
  if (r < 0.25) return `${pick(words)} `.repeat(int(2, 5)) + pick(words);
  return sentence(int(2, r < 0.9 ? 12 : 60));
}
const valueFor = (choices) => {
  const r = rand();
  if (r < 0.08) return undefined;
  if (r < 0.13) return null;
  if (r < 0.16) return 1;
  return pick(choices);
};

const docs = [];
const base = 1793892337704;
for (let i = 0; i < docCount; i++) {
  // A distinct creation time each, with a fraction as the store gives them: Postgres leaves the order
  // of rows of equal rank and equal time open.
  const created = base + i * 1000 + int(0, 999) + int(0, 999) / 1000;
  const fields = { n: i };
  const body = bodyFor(i);
  if (body !== undefined) fields.body = body;
  const ws = valueFor(['w1', 'w1', 'w2', 'w3']);
  if (ws !== undefined) fields.workspaceId = ws;
  const ch = valueFor(['c1', 'c2', 'c3']);
  if (ch !== undefined) fields.channelId = ch;
  docs.push([`m${String(i).padStart(4, '0')}`, created, fields]);
}

const UNDEFINED = { $undefined: null };
function textFor() {
  const w = pick(words);
  const r = rand();
  if (r < 0.04) return pick(['', ' ', '!!!', '—', '<>', '_', '😀']);
  if (r < 0.45) return [...w].slice(0, int(1, 5)).join(''); // typing: the first few characters
  if (r < 0.6) return chance(0.5) ? w.toUpperCase() : w;
  if (r < 0.85) return Array.from({ length: int(2, 4) }, () => [...pick(words)].slice(0, int(1, 8)).join('')).join(pick([' ', ', ', '-', '.']));
  if (r < 0.92) return Array.from({ length: int(14, 20) }, () => pick(words)).join(' ');
  return pick(['zebr', 'zebra', 'ze', 'aé', 'AÉ']);
}
function filtersFor() {
  const r = rand();
  if (r < 0.25) return [];
  if (r < 0.6) return [['workspaceId', pick(['w1', 'w2', 'w3', 'w4'])]];
  if (r < 0.64) return [['workspaceId', UNDEFINED]];
  if (r < 0.68) return [['workspaceId', null]];
  if (r < 0.7) return [['workspaceId', 1]];
  if (r < 0.88) return [['workspaceId', pick(['w1', 'w2'])], ['channelId', pick(['c1', 'c2', 'c3', null, UNDEFINED])]];
  if (r < 0.95) return [['channelId', pick(['c1', 'c2', null, UNDEFINED, 1])]];
  // Two filters on one field: the second replaces the first (the engine keeps them in a Map).
  return [['workspaceId', 'w3'], ['workspaceId', pick(['w1', 'w2'])]];
}

const searches = [];
for (let i = 0; i < searchCount; i++) {
  const take = chance(0.4) ? int(0, 30) : null;
  const filter = chance(0.2) ? 'even' : null;
  searches.push([textFor(), filtersFor(), take, filter]);
}

const docsJson = JSON.stringify(docs.map(([id, created, fields]) => [id, created, convexToJson(fields)]));
const sql = postgres(PG_URL, { max: 1, onnotice: () => {} });
const out = [];
try {
  for (const [text, filters, take, filter] of searches) {
    // runtime.ts openStream: the filters as a Map, decoded from the wire.
    const eqs = new Map();
    for (const [f, v] of filters) eqs.set(f, v !== null && typeof v === 'object' && '$undefined' in v ? undefined : v);
    let rows = [];
    // runtime.ts fillStream, with `documents` in place of atlas.documents.
    const q = tsQuery(text);
    if (q) {
      const p = new Params();
      const where = [`tbl = ${p.add('messages')}`, ...[...eqs].map(([k, v]) => compare(p, k, '=', v))].join(' and ');
      const tq = `to_tsquery('simple', ${p.add(q)})`;
      const lim = Math.min(filter ? 1024 : (take ?? 1024), 1024);
      const documents = `(select e->>0 as id, 'messages' as tbl, (e->>1)::float8 as creation_time, e->2 as doc from jsonb_array_elements(${p.add(docsJson)}::text::jsonb) e)`;
      rows = await sql.unsafe(
        `select id, tbl, creation_time, doc from ${documents} documents where ${where} and ${tsvExpr('body')} @@ ${tq} order by ts_rank(${tsvExpr('body')}, ${tq}) desc, creation_time desc limit ${lim}`,
        p.values,
      );
    }
    // runtime.ts nextMatch: the `.filter()` on the rows fetched, then the limit.
    const kept = rows.filter((r) => !filter || r.doc.n % 2 === 0).slice(0, take ?? Infinity);
    out.push([text, filters, take, filter, kept.map((r) => r.id)]);
  }
} finally {
  await sql.end();
}
process.stdout.write(
  '{"docs": [\n' + docs.map((d) => JSON.stringify(d)).join(',\n') + '\n],\n"searches": [\n' + out.map((s) => JSON.stringify(s)).join(',\n') + '\n]}\n',
);

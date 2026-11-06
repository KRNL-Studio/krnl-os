#!/usr/bin/env node
// Test cases for krnl-core's text_search.rs, answered by a real Postgres.
//
//   node krnl/tools/text-search-cases.mjs COUNT [SEED] > cases.json
//
// Makes COUNT seeded random documents and search strings from the pieces Postgres's
// default text-search parser treats specially, then asks Postgres what the hub's
// search does with each (hub/server/engine/sql.ts tsvExpr and tsQuery):
//   to_tsvector('simple', doc)::text, to_tsquery('simple', tsQuery(q))::text,
//   the @@ result and ts_rank as float4 bits (hex, big-endian).
// Prints a JSON array with one case per line: [doc, q, vector, tsquery, match, rank].
// The last three are null when tsQuery(q) has no terms (the hub then returns nothing).
// The same COUNT and SEED give the same file. Read-only: it only runs SELECTs.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const postgres = createRequire(join(here, '../../hub/package.json'))('postgres');
const PG_URL = process.env.TEXT_SEARCH_PG_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';

const count = Number(process.argv[2]);
const seed = Number(process.argv[3] ?? 20261106);
if (!Number.isInteger(count) || count < 1 || !Number.isInteger(seed)) {
  console.error('usage: node krnl/tools/text-search-cases.mjs COUNT [SEED]');
  process.exit(2);
}

// Copied from hub/server/engine/sql.ts so the cases follow the hub exactly.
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
let rand = rng32(seed);
const int = (lo, hi) => lo + Math.floor(rand() * (hi - lo + 1));
const pick = (xs) => xs[Math.floor(rand() * xs.length)];
const chance = (p) => rand() < p;

const ascii = ['the', 'quick', 'brown', 'fox', 'search', 'index', 'krnl', 'atlas', 'data', 'base', 'note', 'issue', 'board', 'doc', 'a', 'i', 'x', 'id', 'foo', 'bar', 'baz', 'qux', 'hello', 'world', 'test', 'tests', 'testing', 'run', 'runs', 'agent', 'release', 'v', 'e', 'abc', 'zz', 'select', 'from', 'where', 'script', 'style'];
const intl = [
  'café', 'naïve', 'straße', 'STRASSE', 'Æsir', 'øre', 'Ελληνικά', 'ΟΔΟΣ', 'σοφία', 'ΣΊΣΥΦΟΣ', 'москва', 'ЖУРНАЛ', 'ж', 'ß', 'é', 'ÉCOLE',
  '中文', '中', '日本語', 'ひらがな', 'カタカナ', '한국어', 'العربية', 'עברית', 'हिन्दी', 'नमस्ते', 'தமிழ்', 'ไทย', 'ต่างๆ', 'กรุงเทพฯ',
  'İstanbul', 'ıspanak', 'ǅemal', 'ﬁle', 'Ⓐⓑ', '½', 'x²', '①', 'ⅻ', 'Ⅻ', '٣٤٥', '১২৩', '٣a', 'ＡＢＣ', '１２３', '𝐀𝐁𝐂', '𐐀𐐨', '𠜎', '𰀀', 'Ꟁꟁ', 'Ᵹ',
  'e\u0301cole', 'nai\u0308ve', 'a\u200db', 'foo\u200bbar', 'co\u00adop', 'ﷺ', 'ǈ', 'Ⱥⱥ', 'K', 'Ω', 'ẞ', 'ŉ', 'ᾈ', 'ΐ', 'ǰ', 'Ǆ', 'ꞵ', 'ꭰ', 'Ꭰ', 'ᏸ',
  'ক্ষ', 'ক্ষমা', 'ਪੰਜਾਬੀ', 'ગુજરાતી', 'ଓଡ଼ିଆ', 'తెలుగు', 'ಕನ್ನಡ', 'മലയാളം', 'සිංහල', 'བོད་', 'မြန်မာ', 'ខ្មែរ', 'ລາວ', 'ᠮᠣᠩᠭᠣᠯ', 'ⴰⵎⴰⵣⵉⵖ', 'ꦗꦮ',
];
const numbers = ['0', '7', '42', '007', '1234567890123456789012345', '3.14', '-2', '+7', '-0.5', '+.5', '1.5e3', '1e-5', '2E+10', '6.02e23', '1.', '.5', '1.2.3', '10.0.1', 'v1.2', '1.2.3.4', '1.2.3-beta', '1,000', '12:30', '2024-01-15', '1/2', '3rd', '4th', 'a1b2', '1a2b', '0x1F', '-1.2.3', '1.2e', '1e', '5e+', '-', '+', '1-2-3', '99.9%', '$5', '#1', '1_000', '٣٫٤'];
const hyphens = ['foo-bar', 'foo-bar-baz', 'state-of-the-art', 'x--y', '-foo', 'foo-', 'a-1', '1-a', 'e-mail', 'co-op', 'über-cool', 'réseau-social', 'foo-1-bar', '2-way', 'a-b-1-c', 'x-', '---', 'ab-12cd', '12-ab', 'mid-é', 'é-mid', 'a-é-1', 'foo-bar.com', 'one-two-three-four-five'];
const paths = ['a.b', 'a..b', '.hidden', './run.sh', '../up', '/usr/local/bin', 'C:\\Users\\x', '~/notes.txt', '~rohit/x', 'file.tar.gz', 'README.md', 'a/b/c', '/', '//', 'a/', '/a', 'x.y.z', 'foo.bar.baz.qux', '/x_1/y-2', '..', '...', '/.', '~', 'a.1', '1.a', 'foo/bar.c', '/é/x'];
const nets = [
  'user@example.com', 'first.last@sub.example.co.uk', 'a@b', '@mention', 'foo@', 'x@y.z', 'u_s-e.r@ex-ample.com', 'a@b@c.com', 'x@1.2', 'me@localhost',
  'example.com', 'www.example.org', 'sub.domain.example.io:8080', 'localhost:3000', 'a_b.example.com', 'foo-.com', 'ex.co', 'a.bc', '1.2.3.4:80', 'x.y:z',
  'http://example.com', 'https://example.com/path/to?q=1&b=2#frag', 'ftp://files.example.net/pub', 'http://localhost:8080/x', 'https://例え.jp/パス', 'http://a.b/c\'d',
  'mailto:x@y.com', 'http://x.com/<b>', 'example.com/path', 'www.x.com/a/b.html', 'git@github.com:org/repo.git', 'http://', 'https://x', 'http:/x.com', 'x.com/a"b', 'a.com/~u/%20x',
  'krnl://issue/KOB-182', 'http://user:pw@host.com/x', 'https://a.b.c.d.e.f.com/' + 'p'.repeat(40), 'a.com/b/c/d?e', 'example.com/é',
];
const markup = ['<b>', '</b>', '<p class="x">', "<a href='http://x.com'>", '<br/>', '<br />', '<!-- note -->', '<script>var x = 1;</script>', '<style>.a{}</style>', '<?xml version="1.0"?>', '<!DOCTYPE html>', '<div\n>', '<x a="\\"q">', '&amp;', '&lt;', '&#123;', '&#x1F600;', '&foo;', '&bar', '&#;', '&x:y;', '&a.b-c;', '<', '>', '< b >', '<1>', '<_x>', '</', '<!->', '<SCRIPT>hidden words</SCRIPT>', '<script src=x>', '</script>', '<style>', '</style >', '<a b=c d>', '<a\tb>'];
const unders = ['snake_case', '_private', '__init__', 'a_1', '1_a', 'x_', '_', 'foo_bar_baz', 'é_x', '_1'];
const puncts = ',.;:!?\'"()[]{}*#$%^`|\\=+~<>-/@&';
const emoji = ['😀', '👍🏽', '🇬🇧', '👨‍👩‍👧', '❤️', 'a😀b', '✓', '★', '™', '©', '⚡x', '🙂🙃'];
const spaces = [' ', ' ', ' ', '  ', '\t', '\n', '\r\n', '\u00a0', '\u2003', '\u3000', '\u200b', '\u2028', '\u0085', '\u000b', '\u1680', '\u2007', '\f'];

const recase = (w) => {
  const r = rand();
  if (r < 0.6) return w;
  if (r < 0.75) return w.toUpperCase();
  if (r < 0.9) return w.charAt(0).toUpperCase() + w.slice(1);
  return [...w].map((c) => (chance(0.5) ? c.toUpperCase() : c)).join('');
};
function randomCodePoint() {
  for (;;) {
    const r = rand();
    const c = r < 0.5 ? int(0x80, 0x2fff) : r < 0.8 ? int(0x3000, 0xffff) : r < 0.95 ? int(0x10000, 0x3ffff) : int(0x40000, 0x10ffff);
    if (c >= 0xd800 && c <= 0xdfff) continue;
    return String.fromCodePoint(c);
  }
}
function longRun() {
  switch (int(0, 8)) {
    case 0: return 'a'.repeat(2047);
    case 1: return 'b'.repeat(2048);
    case 2: return 'é'.repeat(1023) + 'e';
    case 3: return 'é'.repeat(1024);
    case 4: return 'Ⱥ'.repeat(int(680, 1100)); // 2 bytes each, 3 once lower-cased
    case 5: return '\u212a'.repeat(int(600, 700)); // Kelvin sign: 3 bytes, 1 once lower-cased
    case 6: return '9'.repeat(int(2000, 2100));
    case 7: return 'x'.repeat(int(100, 600)) + '-' + 'y'.repeat(int(1500, 1600));
    default: return pick(ascii).repeat(int(50, 300));
  }
}
function piece() {
  const r = rand();
  if (r < 0.28) return recase(pick(ascii));
  if (r < 0.43) return recase(pick(intl));
  if (r < 0.50) return pick(numbers);
  if (r < 0.56) return recase(pick(hyphens));
  if (r < 0.61) return pick(paths);
  if (r < 0.69) return pick(nets);
  if (r < 0.74) return pick(markup);
  if (r < 0.77) return pick(unders);
  if (r < 0.82) return Array.from({ length: int(1, 3) }, () => pick(puncts)).join('');
  if (r < 0.85) return pick(emoji);
  if (r < 0.92) return Array.from({ length: int(1, 4) }, randomCodePoint).join('');
  if (r < 0.96) return recase(pick(ascii)) + pick(['-', '.', '@', '/', '_', ':', '+', '&', '<', "'"]) + piece();
  if (r < 0.997) return pick(ascii).slice(0, int(1, 3)) + pick(intl) + int(0, 99);
  return longRun();
}
function joinPieces(n) {
  let s = '';
  for (let i = 0; i < n; i++) {
    if (i > 0) s += chance(0.12) ? '' : chance(0.2) ? pick(spaces) : ' ';
    s += piece();
  }
  return s;
}
function documentFor(i) {
  if (i % 1000 === 999) {
    // Past the 16383 position cap and the 255 positions kept per lexeme.
    const w = pick(ascii);
    return `${w} `.repeat(int(16300, 16500)) + joinPieces(int(3, 12));
  }
  const r = rand();
  if (r < 0.03) return '';
  if (r < 0.05) return pick(spaces) + pick(puncts);
  if (r < 0.065) return `${pick(ascii)} `.repeat(int(250, 300)) + pick(ascii);
  return joinPieces(int(1, r < 0.9 ? 14 : 40));
}
function queryFor(doc) {
  const r = rand();
  const words = doc.match(/[^\s]+/gu) ?? [];
  const fromDoc = () => {
    if (!words.length) return piece();
    let w = pick(words);
    // By code point: slicing UTF-16 could leave half a surrogate pair, which Rust cannot read.
    if (w.length > 40) w = [...w].slice(0, int(1, 40)).join('');
    if (chance(0.4)) w = [...w].slice(0, int(1, Math.max(1, [...w].length))).join('');
    return recase(w);
  };
  if (r < 0.04) return pick(['', ' ', '!!!', '\u2014', '<>', '&', '😀', '\u0301']);
  if (r < 0.50) return Array.from({ length: int(1, 3) }, fromDoc).join(pick([' ', ' ', ', ', '-', '.', '/', '']));
  if (r < 0.80) return Array.from({ length: int(1, 4) }, () => (chance(0.5) ? fromDoc() : piece())).join(' ');
  if (r < 0.88) return Array.from({ length: int(14, 24) }, () => (chance(0.5) ? fromDoc() : recase(pick(ascii)))).join(' ');
  if (r < 0.95) return recase(pick(intl)) + ' ' + fromDoc();
  return joinPieces(int(1, 6));
}

const cases = [];
for (let i = 0; i < count; i++) {
  rand = rng32((seed ^ Math.imul(i + 1, 0x9e3779b1)) >>> 0);
  const doc = documentFor(i);
  const q = queryFor(doc);
  cases.push([doc, q, tsQuery(q)]);
}

const sql = postgres(PG_URL, { max: 1, onnotice: () => {} });
const out = [];
try {
  const batch = 200;
  for (let start = 0; start < cases.length; start += batch) {
    const slice = cases.slice(start, start + batch);
    const rows = await sql.unsafe(
      `select v, qt, m, r from (
         select i, to_tsvector('simple', d)::text as v, q::text as qt,
                to_tsvector('simple', d) @@ q as m,
                encode(float4send(ts_rank(to_tsvector('simple', d), q)), 'hex') as r
         from (select i, e->>0 as d, to_tsquery('simple', e->>1) as q
               from jsonb_array_elements($1::text::jsonb) with ordinality as t(e, i)) s) x
       order by i`,
      [JSON.stringify(slice.map(([d, , tq]) => [d, tq]))],
    );
    rows.forEach((row, k) => {
      const [doc, q] = slice[k];
      out.push([doc, q, row.v, row.qt, row.m, row.r]);
    });
  }
} finally {
  await sql.end();
}
process.stdout.write('[\n' + out.map((c) => JSON.stringify(c)).join(',\n') + '\n]\n');

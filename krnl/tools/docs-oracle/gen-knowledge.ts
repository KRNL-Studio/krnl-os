// Runs today's search helpers (hub/convex/lib/knowledge.ts) over a corpus and writes what they
// give, for krnl-docs to match:
//   ./node_modules/.bin/tsx gen-knowledge.ts > ../../crates/krnl-docs/tests/fixtures/knowledge.json
// Inputs are JSON text where today's code takes parsed JSON, so key order reaches Rust as written.
import { createHash } from 'node:crypto';
import {
  internalDocTargets,
  markdownText,
  matchesWords,
  pageSize,
  relevance,
  richText,
  searchTail,
  searchWords,
  snippet,
  tags,
  reviewDate,
  INDEXED_CHARS,
} from '../../../hub/convex/lib/knowledge';

const run = (f: () => unknown) => {
  try {
    const value = f();
    return { value: value === undefined ? null : value instanceof Set ? [...value] : value };
  } catch (e: any) {
    return { error: e?.data?.message ?? String(e?.message ?? e) };
  }
};

const queries = [
  '',
  'hello',
  'Hello World hello',
  'release-notes v2.1',
  'ﬁle ＡＢＣ ① ²',
  'İstanbul ΟΔΟΣ straße',
  'नमस्ते दुनिया',
  '日本語の検索',
  'emoji 👋🏽 rocket🚀',
  "don't stop",
  'a'.repeat(500),
  'a'.repeat(501),
  '👋'.repeat(251),
  Array.from({ length: 32 }, (_, i) => `w${i}`).join(' '),
  Array.from({ length: 33 }, (_, i) => `w${i}`).join(' '),
  Array.from({ length: 40 }, () => 'same').join(' '),
];

const texts = [
  '',
  'Hello world',
  'The release notes for v2.1 are here. Release early, release often.',
  'Some **bold** text with [a link](https://x.test/a_b) and ![an image](i.png) <b>tag</b> # heading > quote `code`',
  'Driver of the river. A river runs through it, rivers everywhere.',
  'İstanbul is not istanbul; ΟΔΟΣ οδός; STRASSE straße',
  'नमस्ते दुनिया, नमस्ते!',
  '日本語の検索はトークンが長い',
  'tabs\tand spaces and﻿BOM\u0085NEL  end  ',
  'emoji 👋🏽 then rocket🚀 and 𝒳 maths',
  'ﬁle ＡＢＣ ① ² fine',
  'word '.repeat(400) + 'needle in a haystack',
  'x'.repeat(70) + '👋🏽 ' + 'needle '.repeat(40) + '👋🏽'.repeat(100),
  // The snippet's start and its end each cut a surrogate pair.
  '👋'.repeat(31) + ' needle ' + 'b'.repeat(250),
  'needle ' + '👋'.repeat(200),
];

const wordSets = [
  [],
  ['hello'],
  ['hel'],
  ['hello', 'world'],
  ['world', 'hello'],
  ['release', 'notes'],
  ['release', 'release'],
  ['river'],
  ['riv', 'everywhere'],
  ['istanbul'],
  ['i̇stanbul'],
  ['οδοσ'],
  ['οδος'],
  ['straße'],
  ['नमस'],
  ['日本語の検索はトークンが長い'],
  ['rocket'],
  ['file', 'abc', '1', '2'],
  ['needle'],
  ['needle', 'in', 'a', 'haystack'],
  ['word', 'needle'],
  ['nope'],
];

// Long pages as recipes, so the fixture stays small: each part is [text, times] or
// [prefix, count] for `prefix0 prefix1 ...`. Results past 1000 characters are kept as a SHA-256.
type Part = [string, number] | { numbered: string; count: number };
const recipes: Part[][] = [
  [['short', 1]],
  [['x', INDEXED_CHARS]],
  [['x', INDEXED_CHARS + 1]],
  [['a ', INDEXED_CHARS / 2], [' Zebra zebra ZEBRA unique-words here, and ﬁnal ①', 1]],
  // A surrogate pair across the slice point.
  [['a', INDEXED_CHARS - 201], ['👋🏽word ', 1], ['b', 500], [' tail', 1]],
  // More distinct words past the start than the tail can hold.
  [['a', INDEXED_CHARS - 200], [' ', 1], { numbered: 'w', count: 30000 }],
];
const expand = (parts: Part[]) =>
  parts
    .map((p) => (Array.isArray(p) ? p[0].repeat(p[1]) : Array.from({ length: p.count }, (_, i) => `${p.numbered}${i}`).join(' ')))
    .join('');
const sha = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const small = (r: { value?: unknown; error?: string }) =>
  typeof r.value === 'string' && r.value.length > 1000 ? { sha256: sha(r.value), length: r.value.length } : r;

const rich = [
  '[]',
  '"plain string"',
  JSON.stringify([
    {
      id: 'a',
      type: 'paragraph',
      props: { textColor: 'red' },
      content: [
        { type: 'text', text: 'Hel', styles: { bold: true } },
        { type: 'text', text: 'lo', styles: {} },
        { type: 'link', href: 'https://x.test', content: [{ type: 'text', text: ' there', styles: {} }] },
      ],
      children: [{ id: 'b', type: 'paragraph', content: [{ type: 'text', text: 'child', styles: {} }], children: [] }],
    },
    { id: 'c', type: 'heading', props: { level: 2 }, content: [{ type: 'text', text: 'Heading', styles: {} }], children: [] },
    {
      id: 't',
      type: 'table',
      content: {
        type: 'tableContent',
        rows: [{ cells: [[{ type: 'text', text: 'A', styles: {} }], [{ type: 'text', text: 'B', styles: {} }]] }],
      },
      children: [],
    },
    { id: 'm', type: 'paragraph', content: [{ type: 'mention', props: { memberId: 'x', name: 'Rohit' } }] },
  ]),
  // Children before content, as a store that sorts keys would hold them: the order must survive.
  '[{"children":[{"content":[{"text":"child","type":"text"}],"id":"b","type":"paragraph"}],"content":[{"text":"parent","type":"text"}],"id":"a","type":"paragraph"}]',
  // A board-like object, with numeric keys that JavaScript reads first.
  '{"boardName":"Plan","elements":{"z9":{"type":"sticky","text":"later"},"10":{"type":"text","text":"ten"},"2":{"type":"text","text":"two"}},"items":["one","two",["three"]],"title":"Board"}',
  '{"type":null,"text":"no type"}',
  '[{"text":"a"},"b",{"text":"c"},1,true,null,{"type":"text","text":"d"}]',
  '{"text":"dup","text":"last wins"}',
  '['.repeat(100) + '"deep"' + ']'.repeat(100),
  '['.repeat(101) + '"too deep"' + ']'.repeat(101),
  '['.repeat(101) + ']'.repeat(101),
  '['.repeat(140) + ']'.repeat(140),
];

const markdowns = [
  '',
  '# Title\n\nSome **bold** and _italic_ with [link](https://x.test/a_b) and ![img](p.png).',
  'Tags <Widget prop="x"> and <br/> kept? a > b and a_b_c `code`',
  '[unclosed](link and [x](y) [](empty)',
  'multi\nline\r\n\ttext nbsp\u0085nel﻿bom',
];

const tagSets: (string[] | undefined)[] = [
  undefined,
  [],
  [' a ', 'a', 'b', ' b'],
  ['ok', ' '],
  ['x'.repeat(100)],
  ['x'.repeat(101)],
  ['👋'.repeat(50)],
  ['👋'.repeat(51)],
  Array.from({ length: 50 }, (_, i) => `t${i}`),
  Array.from({ length: 51 }, (_, i) => `t${i}`),
  ['﻿bom﻿', '\u0085nel'],
];

const targets: [string, string | undefined][] = [
  ['See /docs/abc123 and atlas://doc/XYZ and /docs/abc123 again', undefined],
  ['', '[{"content":[{"type":"link","href":"/docs/fromblock","content":[]}],"id":"a"},{"/docs/inkey":"atlas://doc/second"}]'],
  ['/docs/', '[{"text":"/docs/a\\nb atlas://doc/c-d /docs/_x"}]'],
  ['/docs/one', '[{"b":"/docs/two","a":"/docs/three","1":"/docs/four"}]'],
  [Array.from({ length: 501 }, (_, i) => `/docs/p${i}`).join(' '), undefined],
  [Array.from({ length: 250 }, (_, i) => `/docs/p${i}`).join(' '), JSON.stringify(Array.from({ length: 251 }, (_, i) => `/docs/q${i}`))],
];

const out = {
  pageSize: [1, 100, 0, 101, 1.5, -1, NaN, Infinity, 50].map((n) => ({ n: Number.isNaN(n) ? 'NaN' : Number.isFinite(n) ? n : 'Infinity', ...run(() => pageSize(n)) })),
  searchWords: queries.map((q) => ({ q, ...run(() => searchWords(q)) })),
  texts,
  wordSets,
  // [text][words]: matchesWords, relevance, snippet.
  matrix: texts.map((text) =>
    wordSets.map((words) => ({
      matches: run(() => matchesWords(text, words)),
      relevance: run(() => relevance(text, words)),
      snippet: run(() => snippet(text, words)),
    })),
  ),
  searchTail: recipes.map((recipe) => ({ recipe, ...small(run(() => searchTail(expand(recipe)))) })),
  richText: rich.map((json) => ({ json, ...run(() => richText(JSON.parse(json))) })),
  markdownText: markdowns.map((markdown) => ({ markdown, ...run(() => markdownText(markdown)) })),
  tags: tagSets.map((input) => ({ input: input ?? null, ...run(() => tags(input)) })),
  reviewDate: [undefined, null, 0, 1.5, -1, NaN, Infinity].map((v) => ({
    v: v === undefined ? 'undefined' : v === null ? null : Number.isNaN(v) ? 'NaN' : Number.isFinite(v) ? v : 'Infinity',
    ...run(() => reviewDate(v as number | null | undefined)),
  })),
  internalDocTargets: targets.map(([markdown, blocks]) => ({
    markdown,
    blocks: blocks ?? null,
    ...run(() => internalDocTargets(markdown, blocks === undefined ? undefined : JSON.parse(blocks))),
  })),
};

// A lone surrogate cannot cross into Rust: a snippet that cut a pair is marked, and its half
// pair is U+FFFD, as the browser shows it.
const lone = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
for (const row of out.matrix)
  for (const cell of row) {
    const s = cell.snippet as { value?: unknown; lone?: boolean };
    if (typeof s.value === 'string' && s.value.match(lone)) {
      s.lone = true;
      s.value = s.value.replace(lone, '\ufffd');
    }
  }
process.stdout.write(JSON.stringify(out) + '\n');

#!/usr/bin/env node
/* Pairs of strings and how `localeCompare` orders them on the Node today's backend runs on, for the
   port of `localeCompare` (krnl-core collate.rs). The Rust tests check every pair.

     node tools/collate-cases.mjs [count] > crates/krnl-core/src/collate_cases.json

   Each pair is compared the two ways today's code does: plain `a.localeCompare(b)`, and
   `a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true })` (issueViews.ts, shared/issueView.ts).
   Only the sign is kept. The same seed gives the same pairs. */

const count = Number(process.argv[2] ?? 3000);
let seed = 0x636f6c6c;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (pieces, most) => Array.from({ length: 1 + Math.floor(random() * most) }, () => pick(pieces)).join('');

const PIECES = [
  'a', 'A', 'b', 'B', 'z', 'Z', 'e', 'E', 'é', 'É', 'è', 'ê', 'ë', 'é', 'ß', 'ss', 'SS', 'æ', 'Æ', 'ø', 'å', 'ñ',
  'ı', 'İ', 'i', 'I', 'ﬁ', 'K', 'k', 'ſ', 'œ', 'þ', 'ð', 'ł', 'đ',
  '0', '1', '2', '9', '10', '007', '42', '100', '0001', '99999999999999999999', '１', '٣', '½', '²',
  ' ', '  ', '\t', '-', '_', '.', ',', ':', '!', '?', "'", '"', '(', ')', '[', '#', '@', '&', '/', '+', '=', '<', '~', '$', '€', '%', '*',
  'α', 'Ω', 'д', 'Я', 'ש', 'ع', 'क', 'ก', '中', '文', 'あ', 'ア', '한', '😀', '👍🏽', '🇬🇧', '​', ' ',
  'SEO', 'seo', 'Launch', 'launch', 'v2', 'v10', 'Q1', 'q1', 'Plan', 'plan',
];

const pairs = [];
const targeted = [
  ['a', 'B'], ['B', 'a'], ['a', 'A'], ['é', 'e'], ['E', 'é'], ['a10b', 'a2b'], ['v10', 'v9'], ['007', '7'], ['7', '007'],
  ['Item 2', 'item 10'], ['', 'a'], ['', ''], ['a b', 'ab'], ['a-b', 'ab'], ['ß', 'ss'], ['æ', 'ae'], ['１', '1'], ['٣', '3'],
  ['😀', '😁'], ['a😀', 'a'], ['Ω', 'z'], ['中', 'z'], ['z', 'α'], ['K', 'k'], ['ı', 'i'], ['İ', 'i'], ['ﬁ', 'fi'],
  ['SEO, high, open', 'SEO, low'], ['Mixed case', 'mixed case'], ['0.5', '0.10'], ['1,000', '999'], ['x́', 'x'],
];
for (const [a, b] of targeted) pairs.push([a, b]);
for (let i = 0; i < count; i++) {
  const a = some(PIECES, 5);
  // Half the pairs share a beginning, so that the order is decided further in.
  const b = random() < 0.5 ? a.slice(0, Math.floor(random() * a.length)) + some(PIECES, 3) : some(PIECES, 5);
  pairs.push([a.toWellFormed(), b.toWellFormed()]);
}

const sign = (n) => Math.sign(n);
const out = pairs.map(([a, b]) => ({
  a,
  b,
  plain: sign(a.localeCompare(b)),
  base_numeric: sign(a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true })),
}));
process.stdout.write(
  JSON.stringify({ node: process.version, icu: process.versions.icu, cldr: process.versions.cldr, pairs: out }) + '\n',
);

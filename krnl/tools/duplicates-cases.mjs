#!/usr/bin/env node
/* Issue titles and what today's code makes of them, for the port of hub/convex/lib/duplicates.ts
   (krnl-api functions/duplicates.rs) and the order issues:duplicateChoices gives. The Rust tests
   check every case.

     node tools/duplicates-cases.mjs [count] > crates/krnl-api/src/functions/duplicates/cases.json

   lib/duplicates.ts is imported as it is (Node strips its types). Each `words` case is a title and
   its wordsOf, sorted. Each `pairs` case is two titles and likeness of their words, as the float's
   bits. Each `choices` case is a title, the candidates as the walk meets them, and the order and
   `likely` that issues.ts duplicateChoices gives them. The same seed gives the same cases. */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { wordsOf, likeness, LIKELY } = await import(pathToFileURL(path.join(HERE, '../../hub/convex/lib/duplicates.ts')).href);

const count = Number(process.argv[2] ?? 600);
let seed = 0x64757073;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (pieces, most) => Array.from({ length: 1 + Math.floor(random() * most) }, () => pick(pieces));

// A small vocabulary, so that titles share words often enough to be alike.
const WORDS = [
  'Fix', 'fix', 'FIX', 'board', 'Boards', 'boards', 'export', 'Export', 'exports', 'the', 'and', 'for', 'with', 'should',
  'login', 'Login', 'logins', 'page', 'pages', 'class', 'classes', 'bus', 'gas', 'news', 'status', 'Step', '3', '4', '42',
  '２', '٣', '²', 'Ⅻ', 'v2', 'a', 'an', 'is', 'to', 'café', 'cafe', 'naïve', 'résumé', 'Straße', 'STRASSE', 'ﬁle', 'file',
  'Ａｐｐ', 'app', '𝐀𝐁𝐂', 'abc', 'İstanbul', 'istanbul', 'ΟΔΟΣ', 'οδος', 'ΣΑΣ', 'ſs', 'ſtep', '한국어', '漢字', '漢字語',
  'ﾃｽﾄ', 'テスト', 'add', 'make', 'use', 'does', 'any', 'one', 'can', 'not', 'are', 'its', 'was', 'has', 'have', 'but', 'all',
  'from', 'that', 'this', 'into', 'when', 'would', 'could', 'dogs', 'dog', 'issues', 'issue', 'xs', 'sss', 'oss',
];
const BREAKS = [' ', ' ', ' ', '  ', '\t', '\n', ' ', ' ', '　', '﻿', '\u0085', '​', '᠎', '-', ', ', ': ', '/', '.', "'", '😀', '_', '#'];

const titleOf = (ws) =>
  ws.map((w, i) => (i ? pick(BREAKS) : random() < 0.2 ? pick(BREAKS) : '') + w).join('') + (random() < 0.2 ? pick(BREAKS) : '');
const title = () => titleOf(some(WORDS, 8));
/** Another title on much the same words: some dropped, a few added, shuffled. */
function near(ws) {
  const out = [...ws.filter(() => random() < 0.7), ...Array.from({ length: Math.floor(random() * 3) }, () => pick(WORDS))];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

const targeted = [
  '', ' ', 'a', 'ab', 'abc', '3', '٣', 'Ⅻ', 'the', 'The and for', 'Step 3', 'Step 4', 'issues', 'issuess', 'class', 'bus',
  'buses', 'ΟΔΟΣ ΟΔΟΣ', 'ΣΑΣ', 'İİİ', 'café café', 'café', '𝐀𝐁𝐂 abc', 'Ａｐｐ app', 'ﬁle file', 'ſtep step', 'v2 v3 v22',
  '😀😀😀', '한국어', '漢字', '漢字語', 'ﾃｽﾄ テスト', 'xs xss', 'a b cde', 'one two three', 'x'.repeat(300),
];
const titles = [...targeted, ...Array.from({ length: count }, title)];

const bits = (n) => {
  const v = new DataView(new ArrayBuffer(8));
  v.setFloat64(0, n);
  return v.getBigUint64(0).toString(16).padStart(16, '0');
};

const words = titles.map((t) => ({ title: t, words: [...wordsOf(t)].sort() }));
const pairs = Array.from({ length: count }, () => {
  const ws = some(WORDS, 8);
  const [a, b] = random() < 0.2 ? [pick(titles), pick(titles)] : [titleOf(ws), titleOf(near(ws))];
  return { a, b, bits: bits(likeness(wordsOf(a), wordsOf(b))) };
});
// issues.ts duplicateChoices, after the walk: likeliest first, the walk's order among equals.
const choices = Array.from({ length: Math.floor(count / 4) }, () => {
  const ws = some(WORDS, 8);
  const t = titleOf(ws);
  const candidates = Array.from({ length: Math.floor(random() * 12) }, () => (random() < 0.7 ? titleOf(near(ws)) : pick(titles)));
  const w = wordsOf(t);
  const ranked = candidates
    .map((c, i) => ({ i, score: likeness(w, wordsOf(c)) }))
    .sort((a, b) => b.score - a.score);
  return { title: t, candidates, order: ranked.map((x) => x.i), likely: ranked.map((x) => x.score >= LIKELY) };
});

process.stdout.write(JSON.stringify({ node: process.version, words, pairs, choices }) + '\n');

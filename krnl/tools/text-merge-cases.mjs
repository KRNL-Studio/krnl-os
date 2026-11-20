#!/usr/bin/env node
/* Three-way text merges and what today's code makes of them, for the port of hub/convex/lib/textMerge.ts
   (krnl-api functions/text_merge.rs). The Rust tests check every case.

     node tools/text-merge-cases.mjs [count] > crates/krnl-api/src/functions/text_merge/cases.json

   lib/textMerge.ts is imported as it is (Node strips its types). Each case is [base, theirs, mine, merged].
   The edits are the ones tests/boardOpsParity.test.ts makes, plus runs of every kind of white space (a word
   added or deleted beside one moves left over it), and long texts past the 1000-edit cut, where two texts
   are one replacement. The same seed gives the same cases. */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { mergeText } = await import(pathToFileURL(path.join(HERE, '../../hub/convex/lib/textMerge.ts')).href);

const count = Number(process.argv[2] ?? 3000);
let s = 7;
const next = () => (s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32;
const int = (n) => Math.floor(next() * n);
const pick = (xs) => xs[int(xs.length)];

// JavaScript's \s, and a few characters it does not count (U+0085, U+200B, U+180E).
const SPACES = [' ', ' ', ' ', '\n', '\t', ' ', '　', '﻿', ' ', '\u0085', '​', '᠎'];
const PIECES = ['a', 'b', 'c', 'é', '🌍', 'é', ...SPACES];
const word = () => Array.from({ length: 1 + int(6) }, () => pick(PIECES)).join('');
const edit = (text) => {
  const chars = Array.from(text);
  const at = int(chars.length + 1);
  chars.splice(at, int(4), ...Array.from(next() < 0.7 ? word() : ''));
  return chars.join('');
};

const cases = [];
const add = (base, theirs, mine) => cases.push([base, theirs, mine, mergeText(base, theirs, mine)]);

// The parity test's own cases.
add('Original', 'Original apples', 'Original bananas');
add('Original', 'Hello Original', 'Original!');
add('Original', 'The Original', 'Original text');

for (let i = 0; i < count; i++) {
  const base = Array.from({ length: int(6) }, word).join(pick(SPACES));
  let theirs = edit(base),
    mine = edit(base);
  if (next() < 0.3) theirs = edit(theirs);
  if (next() < 0.3) mine = edit(mine);
  if (next() < 0.1) mine = edit(edit(edit(mine)));
  add(base, theirs, mine);
}

// Past 1000 single edits: long texts that differ everywhere.
for (let i = 0; i < 12; i++) {
  const n = 400 + int(900);
  const base = Array.from({ length: n }, () => pick(['a', 'b', ' '])).join('');
  const theirs = Array.from({ length: n }, () => pick(['a', 'c', ' '])).join('');
  const mine = i % 2 ? base + ' tail' : Array.from({ length: n }, () => pick(['b', 'd', ' '])).join('');
  add(base, theirs, mine);
}

process.stdout.write(JSON.stringify(cases) + '\n');

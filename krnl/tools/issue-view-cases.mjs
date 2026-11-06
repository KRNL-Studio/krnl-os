#!/usr/bin/env node
/* Saved issue views and what today's code keeps of each, for the port of hub/shared/issueView.ts's
   cleanView and isDefaultView (krnl-api functions/issue_views/view.rs). The Rust tests check every case.

     node tools/issue-view-cases.mjs [count] > crates/krnl-api/src/functions/issue_views/view_cases.json

   shared/issueView.ts is imported as it is (Node strips its types). Each case is a view as
   `issueViewShape` takes it, `cleanView` of it and `isDefaultView` of that. The same seed gives
   the same cases. */

import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const { cleanView, isDefaultView, EMPTY_VIEW, ISSUE_STATUSES, SORT_KEYS, WHO } = await import(
  pathToFileURL(path.join(HERE, '../../hub/shared/issueView.ts')).href
);

const count = Number(process.argv[2] ?? 800);
let seed = 0x76696577;
const random = () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const some = (pieces, most) => Array.from({ length: Math.floor(random() * (most + 1)) }, () => pick(pieces));
const text = (pieces, most) => some(pieces, most).join('');

const SPACES = [' ', '  ', '\t', '\n', ' ', ' ', '　', '﻿', '\u0085', '​'];
const LETTERS = ['a', 'B', 'seo', 'SEO', 'Design', 'é', 'É', 'ß', 'İ', 'Σ', 'ς', 'ﬁ', '😀', 'Ａ', '', '1', '-', '_', '#'];
const FOLDERS = ['all', 'none', '', 'f'.repeat(64), 'f'.repeat(65), '😀'.repeat(32), '😀'.repeat(33), 'jd7abc', ' all'];
const PRIORITIES = [0, 1, 2, 3, 4, 5, -1, 2.5, -0, 4.000001, 1e3, 3];

function view() {
  const v = {
    q: random() < 0.3 ? '' : text([...SPACES, ...LETTERS], 8),
    who: pick(WHO),
    folder: random() < 0.5 ? 'all' : pick(FOLDERS),
    pins: random() < 0.3,
    labels: some([...LETTERS, ' SEO ', 'x'.repeat(64), 'x'.repeat(65), '😀'.repeat(32), '😀'.repeat(33), '  ', ''], random() < 0.1 ? 30 : 4).map(
      (l) => (random() < 0.3 ? pick(SPACES) + l + pick(SPACES) : l),
    ),
    priorities: some(PRIORITIES, 4),
    statuses: some(ISSUE_STATUSES, 4),
    sort: random() < 0.4 ? null : { by: pick(SORT_KEYS), dir: pick(['asc', 'desc']) },
  };
  const stale = random();
  if (stale < 0.4) v.stale = stale < 0.2;
  return v;
}

const targeted = [
  { ...EMPTY_VIEW },
  { ...EMPTY_VIEW, stale: undefined },
  { ...EMPTY_VIEW, q: '   ' },
  { ...EMPTY_VIEW, q: 'x'.repeat(199) + '😀' },
  { ...EMPTY_VIEW, q: 'x'.repeat(198) + '😀' },
  { ...EMPTY_VIEW, q: '  ' + 'x'.repeat(199) + ' y' },
  { ...EMPTY_VIEW, q: 'a'.repeat(199) + ' bcd' },
  { ...EMPTY_VIEW, folder: '' },
  { ...EMPTY_VIEW, sort: { by: 'title', dir: 'asc' } },
  { ...EMPTY_VIEW, sort: { by: 'due', dir: 'desc' } },
  { ...EMPTY_VIEW, priorities: [9, 2.5] },
  { ...EMPTY_VIEW, labels: ['  '] },
  { ...EMPTY_VIEW, labels: ['SEO', 'design', 'seo'], priorities: [4, 2, 2, 9], statuses: ['done', 'todo'] },
  { ...EMPTY_VIEW, labels: ['Ａ', '😀', '', 'z'] },
  { ...EMPTY_VIEW, labels: Array.from({ length: 25 }, (_, i) => `l${String(i).padStart(2, '0')}`) },
];

const views = [...targeted.map((v) => JSON.parse(JSON.stringify(v))), ...Array.from({ length: count }, view)];
const cases = views.map((v) => {
  const clean = cleanView(v);
  return { view: v, clean, isDefault: isDefaultView(clean) };
});
process.stdout.write(JSON.stringify({ node: process.version, cases }) + '\n');

#!/usr/bin/env node
/* The side-by-side job's verdict (.github/workflows/side-by-side.yml): every call answered the same,
   apart from the calls known.json lists as known to differ, each under what clears it.

     node krnl/tools/side-by-side/gate/gate.mjs REPORT [KNOWN]

   REPORT is what run.mjs wrote with --out; KNOWN is known.json beside this file unless given. A call
   is named by its script, its function, and which call of that function it is in that script:
   `agents agents:createAgent #2` is the second call of agents:createAgent in agents.mjs.

   It passes only when the calls that differ are exactly the listed ones. So it fails on:
   - a call that differs and isn't listed: a new mismatch;
   - a listed call that now answers the same: the change that made it match removes it from the list;
   - a listed call the run didn't make: its script changed, and the list must follow it.
   Exit 0 when it passes, 1 when it fails, 2 when it can't read its files. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const [reportFile, knownFile = path.join(path.dirname(fileURLToPath(import.meta.url)), 'known.json')] = process.argv.slice(2);
const stop = (why) => {
  console.error(`${why}\nusage: gate.mjs REPORT [KNOWN]`);
  process.exit(2);
};
if (!reportFile) stop('give the report run.mjs wrote with --out');

const read = (file, what) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    stop(`can't read ${what} ${file}: ${e.message}`);
  }
};
const report = read(reportFile, 'the report');
if (!Array.isArray(report.report)) stop(`${reportFile} is not a report run.mjs wrote: it has no list of calls`);
const known = read(knownFile, 'the list of known differences');
if (typeof known.known !== 'object' || known.known === null || Array.isArray(known.known)) stop(`${knownFile} has no "known" object of reasons, each with its calls`);

/** Each listed call, with the reason it is listed under. */
const listed = new Map();
for (const [why, calls] of Object.entries(known.known)) {
  if (!Array.isArray(calls)) stop(`${knownFile}: "${why}" is not a list of calls`);
  for (const call of calls) {
    if (typeof call !== 'string' || !/^\S+ \S+ #[1-9]\d*$/.test(call)) stop(`${knownFile}: ${JSON.stringify(call)} is not a call, such as "agents agents:createAgent #2"`);
    if (listed.has(call)) stop(`${knownFile}: ${call} is listed twice`);
    listed.set(call, why);
  }
}

/** Each call the run made, by name, in the order made. */
const made = new Map();
const nth = new Map();
for (const r of report.report) {
  const key = `${r.script} ${r.path}`;
  const n = (nth.get(key) ?? 0) + 1;
  nth.set(key, n);
  made.set(`${key} #${n}`, r);
}

const unexpected = [...made].filter(([name, r]) => !r.same && !listed.has(name));
const nowSame = [...listed].filter(([name]) => made.get(name)?.same);
const notMade = [...listed].filter(([name]) => !made.has(name));
const differ = [...made.values()].filter((r) => !r.same).length;

for (const [name, r] of unexpected) {
  const where = r.differences.slice(0, 3).map((d) => d.path).join(', ');
  console.log(`NEW   ${name}${r.by ? ` by ${r.by}` : ''}  differs (${r.differences.length}: ${where})`);
}
for (const [name, why] of nowSame) console.log(`SAME  ${name}  answers the same now: remove it from known.json ("${why}")`);
for (const [name, why] of notMade) console.log(`GONE  ${name}  was not called: its script changed, so update known.json ("${why}")`);

console.log(`\n${made.size} calls, ${differ} differing; ${listed.size} listed in known.json as known to differ.`);
if (unexpected.length || nowSame.length || notMade.length) {
  console.log(`${unexpected.length} new, ${nowSame.length} listed but answering the same, ${notMade.length} listed but not called.`);
  process.exit(1);
}
console.log('Every call answered the same, apart from the known differences.');

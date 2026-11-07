#!/usr/bin/env node
/* The side-by-side job's verdict (.github/workflows/side-by-side.yml): every call answered the same,
   apart from the calls known.json lists as known to differ, each under the KOB issue that clears it.

     node krnl/tools/side-by-side/gate/gate.mjs REPORT [--known FILE] [--before FILE] [--fixed FILE]

   REPORT is what run.mjs wrote with --out. --known is known.json beside this file unless given.
   --before is the list as it was before this change (the base branch's), to name the entries this
   change adds. --fixed is where to write the list without its stale entries (those answering the
   same, and those not called), when it has any: the job turns it into a patch, so a merge that
   leaves the list behind main is fixed by applying it. A call that differs and isn't listed is never
   in it: it needs the KOB issue that clears it. A call is named by its script, its function, and which call of that function it is
   in that script: `agents agents:createAgent #2` is the second call of agents:createAgent in
   agents.mjs.

   It passes only when the calls that differ are exactly the listed ones. So it fails on:
   - a call that differs and isn't listed: a new mismatch;
   - a listed call that now answers the same: the change that made it match removes it from the list;
   - a listed call the run didn't make: its script changed, and the list must follow it.
   The list only shrinks by default. Entries this change adds don't fail the job, but each is named,
   with its issue, here, in the job's summary and as a warning on the run: a pull request that adds
   any lists them in its description with the reason, and needs the coordinator's OK.
   Exit 0 when it passes, 1 when it fails, 2 when it can't read its files. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const stop = (why) => {
  console.error(`${why}\nusage: gate.mjs REPORT [--known FILE] [--before FILE] [--fixed FILE]`);
  process.exit(2);
};
const args = process.argv.slice(2);
const option = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  if (!args[i + 1] || args[i + 1].startsWith('--')) stop(`${name} takes a file`);
  return args.splice(i, 2)[1];
};
const knownFile = option('--known') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'known.json');
const beforeFile = option('--before');
const fixedFile = option('--fixed');
if (args.length !== 1 || args[0].startsWith('--')) stop('give the report run.mjs wrote with --out, and nothing else but the options');
const [reportFile] = args;

const read = (file, what) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    stop(`can't read ${what} ${file}: ${e.message}`);
  }
};

/** A list of known differences: each listed call, with the issue it is listed under. Every group is a
 *  KOB issue with why its calls differ, and at least one call. */
function listOf(file, what) {
  const list = read(file, what);
  if (typeof list.known !== 'object' || list.known === null || Array.isArray(list.known)) stop(`${file} has no "known" object of KOB issues`);
  const calls = new Map();
  for (const [issue, group] of Object.entries(list.known)) {
    if (!/^KOB-[1-9]\d*$/.test(issue)) stop(`${file}: "${issue}" is not a KOB issue: every known difference names the issue that clears it`);
    if (typeof group?.why !== 'string' || !group.why.trim()) stop(`${file}: ${issue} says nothing about why its calls differ`);
    if (!Array.isArray(group.calls) || !group.calls.length) stop(`${file}: ${issue} has no list of calls`);
    for (const call of group.calls) {
      if (typeof call !== 'string' || !/^\S+ \S+ #[1-9]\d*$/.test(call)) stop(`${file}: ${JSON.stringify(call)} is not a call, such as "agents agents:createAgent #2"`);
      if (calls.has(call)) stop(`${file}: ${call} is listed twice`);
      calls.set(call, issue);
    }
  }
  return calls;
}

const report = read(reportFile, 'the report');
if (!Array.isArray(report.report)) stop(`${reportFile} is not a report run.mjs wrote: it has no list of calls`);
const listed = listOf(knownFile, 'the list of known differences');
const before = beforeFile ? listOf(beforeFile, 'the list before this change') : listed;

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
const added = [...listed].filter(([name]) => !before.has(name));
const removed = [...before].filter(([name]) => !listed.has(name));
const differ = [...made.values()].filter((r) => !r.same).length;
const failed = unexpected.length + nowSame.length + notMade.length > 0;

const newLine = ([name, r]) => `${name}${r.by ? ` by ${r.by}` : ''}  differs (${r.differences.length}: ${r.differences.slice(0, 3).map((d) => d.path).join(', ')})`;
for (const c of unexpected) console.log(`NEW      ${newLine(c)}`);
for (const [name, issue] of nowSame) console.log(`SAME     ${name}  answers the same now: remove it from known.json (${issue})`);
for (const [name, issue] of notMade) console.log(`GONE     ${name}  was not called: its script changed, so update known.json (${issue})`);
for (const [name, issue] of added) console.log(`ADDED    ${name}  (${issue}): added to known.json by this change`);
for (const [name, issue] of removed) console.log(`REMOVED  ${name}  (${issue}): removed from known.json by this change`);

if (fixedFile && nowSame.length + notMade.length) {
  const stale = new Set([...nowSame, ...notMade].map(([name]) => name));
  const list = read(knownFile, 'the list of known differences');
  for (const [issue, group] of Object.entries(list.known)) {
    group.calls = group.calls.filter((call) => !stale.has(call));
    if (!group.calls.length) delete list.known[issue];
  }
  fs.writeFileSync(fixedFile, `${JSON.stringify(list, null, 2)}\n`);
  console.log(`\nWrote ${fixedFile}: the list without its ${stale.size} stale entries.`);
}

const tally = `${made.size} calls, ${differ} differing; ${listed.size} listed in known.json as known to differ.`;
console.log(`\n${tally}`);
if (failed) console.log(`${unexpected.length} new, ${nowSame.length} listed but answering the same, ${notMade.length} listed but not called.`);
else console.log('Every call answered the same, apart from the known differences.');
if (added.length) console.log(`${added.length} entries added to known.json: the pull request lists them with the reason, and needs the coordinator's OK.`);

if (process.env.GITHUB_ACTIONS && added.length) {
  console.log(`::warning title=side-by-side: known.json grew::${added.length} calls added to the known differences (${[...new Set(added.map(([, i]) => i))].join(', ')}). The pull request lists them with the reason, and needs the coordinator's OK.`);
}
if (process.env.GITHUB_STEP_SUMMARY) {
  const list = (title, rows) => (rows.length ? [`**${title}** (${rows.length})`, '', ...rows.map((r) => `- \`${r}\``), ''] : []);
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      '### Side-by-side (G1)',
      '',
      `${failed ? '**Failed.**' : '**Passed.**'} ${tally}`,
      '',
      ...list('Differ, and not known to', unexpected.map(newLine)),
      ...list('Listed, and answering the same now: remove from known.json', nowSame.map(([n, i]) => `${n} (${i})`)),
      ...list('Listed, and not called: update known.json', notMade.map(([n, i]) => `${n} (${i})`)),
      ...list("Added to known.json by this change: needs the coordinator's OK", added.map(([n, i]) => `${n} (${i})`)),
      ...list('Removed from known.json by this change', removed.map(([n, i]) => `${n} (${i})`)),
    ].join('\n') + '\n',
  );
}
process.exit(failed ? 1 : 0);

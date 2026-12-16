#!/usr/bin/env node
/* The side-by-side job's verdict (.github/workflows/side-by-side.yml): every call answered the same,
   apart from the calls known.json lists as known to differ, each under the KOB issue that clears it.

     node krnl/tools/side-by-side/gate/gate.mjs REPORT [--known FILE] [--before FILE] [--fixed FILE]
       [--notices FILE] [--notices-before FILE]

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
   It also fails on a live-update notice the core leaves out (notices.mjs): a table today's backend
   named for a call, as read or written, that the core did not, unless notices.json (beside this file
   unless --notices names another) lists that call and that table with the reason. Like known.json, a
   listed call that no longer leaves its tables out, or was not made, fails until it is removed. And like
   known.json, a call or table this change adds to it (against --notices-before, the base branch's) does
   not fail the job but is named here, in the summary and as a warning, and needs the coordinator's OK.
   Exit 0 when it passes, 1 when it fails, 2 when it can't read its files. */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkNotices, readNotices } from './notices.mjs';

const stop = (why) => {
  console.error(`${why}\nusage: gate.mjs REPORT [--known FILE] [--before FILE] [--fixed FILE] [--notices FILE] [--notices-before FILE]`);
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
const noticesFile = option('--notices') ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'notices.json');
const noticesBeforeFile = option('--notices-before');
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
let listedNotices;
let noticesBefore;
try {
  listedNotices = readNotices(read(noticesFile, 'the list of notices left out'), noticesFile);
  noticesBefore = noticesBeforeFile ? readNotices(read(noticesBeforeFile, 'the list of notices before this change'), noticesBeforeFile) : listedNotices;
} catch (e) {
  stop(e.message);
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
const added = [...listed].filter(([name]) => !before.has(name));
const removed = [...before].filter(([name]) => !listed.has(name));
const differ = [...made.values()].filter((r) => !r.same).length;
let notices;
try {
  notices = checkNotices(made, listedNotices);
} catch (e) {
  stop(`${reportFile}: ${e.message}`);
}
// What this change lets the core leave out that it could not before: a new call, or a new table on one.
const noticesAdded = [...listedNotices]
  .map(([name, e]) => ({ name, reason: e.reason, tables: e.tables.filter((t) => !(noticesBefore.get(name)?.tables ?? []).includes(t)) }))
  .filter((n) => n.tables.length);
const noticesFailed = notices.unlisted.length + notices.stale.length + notices.notMade.length;
const failed = unexpected.length + nowSame.length + notMade.length + noticesFailed > 0;

const newLine = ([name, r]) => `${name}${r.by ? ` by ${r.by}` : ''}  differs (${r.differences.length}: ${r.differences.slice(0, 3).map((d) => d.path).join(', ')})`;
for (const c of unexpected) console.log(`NEW      ${newLine(c)}`);
for (const [name, issue] of nowSame) console.log(`SAME     ${name}  answers the same now: remove it from known.json (${issue})`);
for (const [name, issue] of notMade) console.log(`GONE     ${name}  was not called: its script changed, so update known.json (${issue})`);
for (const [name, issue] of added) console.log(`ADDED    ${name}  (${issue}): added to known.json by this change`);
for (const [name, issue] of removed) console.log(`REMOVED  ${name}  (${issue}): removed from known.json by this change`);
const noticeLines = {
  unlisted: notices.unlisted.map((n) => `${n.name}${n.by ? ` by ${n.by}` : ''}  the core leaves out ${n.tables.join(', ')}`),
  stale: notices.stale.map((n) => `${n.name}  listed for ${n.tables.join(', ')} (${n.reason}), leaves out ${n.now.join(', ') || 'nothing'} now: update notices.json`),
  notMade: notices.notMade.map((n) => `${n.name}  (${n.reason}) was not called: its script changed, so update notices.json`),
};
for (const line of noticeLines.unlisted) console.log(`NOTICE   ${line}`);
for (const line of noticeLines.stale) console.log(`NOTICE   ${line}`);
for (const line of noticeLines.notMade) console.log(`NOTICE   ${line}`);
const noticesAddedLines = noticesAdded.map((n) => `${n.name}: ${n.tables.join(', ')} (${n.reason})`);
for (const line of noticesAddedLines) console.log(`ADDED    ${line}: added to notices.json by this change`);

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
if (noticesFailed) console.log(`Live-update notices: ${notices.unlisted.length} calls leave out a table not in notices.json, ${notices.stale.length} listed calls changed, ${notices.notMade.length} listed calls not made.`);
else console.log(`Live-update notices: the core leaves out none but the ${listedNotices.size} calls notices.json lists.`);
if (added.length) console.log(`${added.length} entries added to known.json: the pull request lists them with the reason, and needs the coordinator's OK.`);
if (noticesAdded.length) console.log(`${noticesAdded.length} calls added to notices.json: the pull request lists them with the reason, and needs the coordinator's OK.`);

if (process.env.GITHUB_ACTIONS && added.length) {
  console.log(`::warning title=side-by-side: known.json grew::${added.length} calls added to the known differences (${[...new Set(added.map(([, i]) => i))].join(', ')}). The pull request lists them with the reason, and needs the coordinator's OK.`);
}
if (process.env.GITHUB_ACTIONS && noticesAdded.length) {
  console.log(`::warning title=side-by-side: notices.json grew::${noticesAdded.length} calls added to the live-update notices the core may leave out. The pull request lists them with the reason, and needs the coordinator's OK.`);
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
      ...list('Live-update notices the core leaves out, not in notices.json', noticeLines.unlisted),
      ...list('Listed in notices.json, and changed', noticeLines.stale),
      ...list('Listed in notices.json, and not called', noticeLines.notMade),
      ...list("Added to notices.json by this change: needs the coordinator's OK", noticesAddedLines),
    ].join('\n') + '\n',
  );
}
process.exit(failed ? 1 : 0);

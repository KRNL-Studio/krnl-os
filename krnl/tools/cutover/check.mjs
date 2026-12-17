#!/usr/bin/env node
/* The checks of the move to the Rust core (docs/cutover.md). cutover.sh runs them; each can be run alone.

     node krnl/tools/cutover/check.mjs footer --export FILE
     node krnl/tools/cutover/check.mjs counts [--hosted-move] --export FILE --import REPORT [--inbox FILE --inbox-import REPORT]
     node krnl/tools/cutover/check.mjs spot --export FILE --url URL --token-file FILE [--sample N]
     node krnl/tools/cutover/check.mjs kit --json FILE --sig FILE --kit-script FILE [--files DIR]
     node krnl/tools/cutover/check.mjs health --file FILE (--frozen | --not-frozen)

   footer   the export is whole (it ends with its footer) and what it says it carries.
   counts   every table in the export's footer is in krnl-import's report with the same rows, each moved in
            or kept aside, and the private inbox archive is accounted for notice by notice.
   spot     the core serving the imported database answers with what the export holds: the workspace, its
            members, every project, and a sample of issues, messages and pages read back by id with their text.
   kit      kit.json verifies against the key atlas-kit.mjs pins, and each served file matches it, as a device
            checks them.
   health   /api/health as saved by curl says writes are frozen, or not.

   Each prints what it checked and exits 0 when everything holds, 1 when anything does not, 2 on bad usage.
   Nothing here prints a token or a key. */

import { createHash, createPublicKey, verify } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { pathToFileURL } from 'node:url';

export class Usage extends Error {}

/** The export file's lines, parsed. A file cut short has no footer, and that is said. */
export function readExport(file) {
  const lines = gunzipSync(fs.readFileSync(file)).toString('utf8').split('\n').filter(Boolean).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      // A parser error can quote part of a credential.
      throw new Error('invalid JSON in the workspace export');
    }
  });
  const header = lines[0];
  const footer = lines.at(-1);
  if (header?.kind !== 'header' || header.format !== 'krnl-os-workspace') throw new Error(`${file} is not a workspace export: it does not start with its header`);
  if (footer?.kind !== 'footer') throw new Error(`${file} has no footer: the export was cut short. Run the export again`);
  return { header, footer, lines };
}

/** krnl-import's report (krnl-import/src/lib.rs `impl Display for Report`) as numbers. */
export function parseImportReport(text) {
  const tables = {};
  let inTable = false;
  let accounted = null;
  let workspace = null;
  for (const line of text.split('\n')) {
    const moved = /^moved in workspace "(.*)" \((\S+)\) as (\S+) \((\S+)\)$/.exec(line);
    if (moved) workspace = { name: moved[1], id: moved[2], email: moved[3], as: moved[4] };
    if (/^table\s+in the file\s+in the store\s+kept aside$/.test(line)) {
      inTable = true;
      continue;
    }
    const row = inTable ? /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)$/.exec(line) : null;
    if (row) {
      tables[row[1]] = { inFile: Number(row[2]), inStore: Number(row[3]), kept: Number(row[4]) };
      continue;
    }
    if (inTable && line.startsWith('files:')) inTable = false;
    const all = /^every row accounted for: (\d+) rows$/.exec(line);
    if (all) accounted = Number(all[1]);
  }
  if (!workspace || accounted === null) throw new Error('this is not a whole krnl-import report: it has no "moved in workspace" or "every row accounted for" line');
  const links = /^form links carried: (\d+)$/m.exec(text);
  return { workspace, tables, accounted, formLinks: links ? Number(links[1]) : null };
}

/** What `footer` says, as lines, and the problems that fail it. */
export function footerSummary({ header, footer }) {
  const lines = [`workspace ${header.workspace.name} (${header.workspace.id}), exported at ${header.exportedAt}`];
  const rows = Object.entries(footer.rows).sort(([a], [b]) => a.localeCompare(b));
  for (const [table, n] of rows) lines.push(`  ${table.padEnd(28)} ${String(n).padStart(9)}`);
  lines.push(`files: ${footer.files} (${footer.bytes} bytes)`);
  const problems = [];
  if (Object.keys(footer.notReached ?? {}).length) lines.push(`rows that name the workspace but no link reached (carried, and the map should learn them): ${JSON.stringify(footer.notReached)}`);
  if (footer.missingFiles?.length) lines.push(`files rows name that the legacy app no longer has (they stay missing after the move): ${footer.missingFiles.length}`);
  const left = (footer.census ?? []).filter((c) => c.inDatabase > (c.exported ?? 0) && c.why);
  if (left.length) {
    lines.push('tables with rows in the database (every workspace) that this export does not carry, and why:');
    for (const c of left) lines.push(`  ${String(c.table).padEnd(28)} ${String(c.inDatabase).padStart(9)}  ${c.why}`);
  }
  return { lines, problems };
}

/** Compare the export's footer with krnl-import's report: every row is in the store or kept aside. */
export function compareCounts(footer, report) {
  const problems = [];
  const lines = [`${'table'.padEnd(28)} ${'exported'.padStart(9)} ${'in file'.padStart(9)} ${'in store'.padStart(9)} ${'kept'.padStart(9)}`];
  let total = 0;
  for (const [table, exported] of Object.entries(footer.rows).sort(([a], [b]) => a.localeCompare(b))) {
    total += exported;
    const got = report.tables[table];
    if (!got) {
      if (exported) problems.push(`${table}: ${exported} rows exported, and the import report does not name the table`);
      lines.push(`${table.padEnd(28)} ${String(exported).padStart(9)} ${'-'.padStart(9)}`);
      continue;
    }
    lines.push(`${table.padEnd(28)} ${String(exported).padStart(9)} ${String(got.inFile).padStart(9)} ${String(got.inStore).padStart(9)} ${String(got.kept).padStart(9)}`);
    if (got.inFile !== exported) problems.push(`${table}: ${exported} rows exported, the import read ${got.inFile}`);
    if (got.inStore + got.kept !== got.inFile) problems.push(`${table}: ${got.inFile} rows read, ${got.inStore} moved in and ${got.kept} kept aside`);
  }
  for (const table of Object.keys(report.tables)) if (!(table in footer.rows) && report.tables[table].inFile) problems.push(`${table}: in the import report, not in the export's footer`);
  if (report.accounted !== total) problems.push(`the import accounted for ${report.accounted} rows, the export's footer counts ${total}`);
  return { lines, problems };
}

/** A form row can be a draft. Check the private publications separately from the form rows. */
export function compareHosted({ header, lines: all }, report) {
  const problems = [];
  if (header.hostedMove !== true) problems.push('expected a hosted move export');
  const rows = all.filter((l) => l.kind === 'row');
  const keys = rows.filter((r) => r.table === 'apiKeys' && r.withheld !== true).length;
  const forms = rows.filter((r) => r.table === 'databaseForms');
  const links = forms.filter((r) => r.doc.tokenHash !== undefined).length;
  const lines = [];
  for (const [name, expected, actual] of [
    ['keys', keys, report.tables.apiKeys?.inStore ?? 0],
    ['forms', forms.length, report.tables.databaseForms?.inStore ?? 0],
    ['form links', links, report.formLinks],
  ]) {
    const line = `${name}: ${expected} exported, ${actual ?? 'no count'} carried`;
    lines.push(line);
    if (actual !== expected) problems.push(line);
  }
  return { lines, problems };
}

/** What `krnl-serve inbox import` prints (krnl-api/src/inbox_history.rs `Report`, in camelCase). */
export const INBOX_REPORT = ['exported', 'imported', 'alreadyPresent', 'missingRecipient', 'missingActor', 'missingTarget'];

/** The private inbox archive (export.mts --inbox) against `krnl-serve inbox import`'s report. */
export function compareInbox(archive, report) {
  const absent = INBOX_REPORT.filter((k) => !Number.isInteger(report?.[k]));
  if (absent.length) return { lines: [], problems: [`inbox: this is not krnl-serve inbox import's report: it has no ${absent.join(', ')}`] };
  const problems = [];
  const notices = archive.notices?.length ?? 0;
  const { exported, imported, alreadyPresent: present, missingRecipient: noRecipient, missingActor: noActor, missingTarget: noTarget } = report;
  const lines = [
    `inbox notices exported ${notices}; the import read ${exported}: ${imported} imported, ${present} there already,`,
    `  ${noRecipient} for someone not a member, ${noActor} from someone not a member, ${noTarget} about something not moved`,
  ];
  if (exported !== notices) problems.push(`inbox: ${notices} notices in the archive, the import read ${exported}`);
  if (imported + present + noRecipient + noActor + noTarget !== exported) problems.push('inbox: the import report does not add up to the notices it read');
  return { lines, problems };
}

/** One query through the core's /api/rpc. */
async function query(url, token, path, args) {
  const res = await fetch(`${url}/api/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: JSON.stringify({ calls: [{ kind: 'query', path, args }] }),
  });
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  const [result] = (await res.json()).results;
  if (result.status !== 'success') throw new Error(`${path}: ${result.errorMessage}`);
  return result.value;
}

/** Every issue status (krnl-api/src/functions/issues.rs STATUSES). */
const STATUSES = ['triage', 'backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'];

/** Every `step`-th item, so the sample spreads over the whole list, at most `n`. */
export const sample = (items, n) => (items.length <= n ? items : items.filter((_, i) => i % Math.ceil(items.length / n) === 0).slice(0, n));

/** Read back what the export holds through the core: the checks `spot` makes. */
export async function spotCheck({ lines: all, header }, url, token, n = 25) {
  const rows = (table) => all.filter((l) => l.kind === 'row' && l.table === table);
  const holds = (value, text) => JSON.stringify(value).includes(JSON.stringify(text).slice(1, -1));
  const problems = [];
  const lines = [];
  const check = (ok, what) => {
    lines.push(`${ok ? 'ok     ' : 'MISSING'} ${what}`);
    if (!ok) problems.push(what);
  };
  const workspace = header.workspace;
  // What is being deleted for good is hidden from lists, on both backends: it is not looked for.
  const going = new Set(rows('deletions').filter((d) => d.doc.finishedAt === undefined).map((d) => d.doc.rootId));
  const kept = (row, ...links) => !going.has(row.id) && links.every((l) => !going.has(row.doc[l]));
  const mine = await query(url, token, 'workspaces:mine', {});
  check(holds(mine, workspace.id) && holds(mine, workspace.name), `the workspace "${workspace.name}" is there`);
  const people = await query(url, token, 'members:list', { workspaceId: workspace.id });
  const current = new Set(rows('members').filter((m) => !m.doc.removed && m.doc.userId).map((m) => m.doc.userId));
  const emails = rows('users').filter((u) => current.has(u.id) && u.doc.email).map((u) => u.doc.email);
  const listed = emails.filter((e) => holds(people, e)).length;
  check(listed === emails.length, `members: ${listed} of ${emails.length} people listed`);
  for (const project of rows('projects').filter((p) => kept(p))) {
    // Every status, and as many closed ones as the list gives. It still leaves some out (an overall cap, and what
    // waits under an issue in triage), so an issue it does not name is opened by its id before it counts as missing.
    const list = await query(url, token, 'issues:list', { projectId: project.id, closedLimit: 5000, filter: { statuses: STATUSES } });
    const issues = rows('issues').filter((i) => i.doc.projectId === project.id && kept(i));
    const unlisted = issues.filter((i) => !holds(list, i.id));
    let missing = 0;
    for (const issue of unlisted) {
      const got = await query(url, token, 'issues:get', { issueId: issue.id }).catch(() => null);
      if (!got || !holds(got, issue.doc.title)) missing++;
    }
    check(
      missing === 0,
      `project ${project.doc.key}: ${issues.length} issues, ${issues.length - unlisted.length} listed, ${unlisted.length - missing} more opened by id${missing ? `, ${missing} not there` : ''}`,
    );
    for (const issue of sample(issues, n)) {
      const got = await query(url, token, 'issues:get', { issueId: issue.id }).catch((e) => ({ error: e.message }));
      check(holds(got, issue.doc.title), `${project.doc.key}-${issue.doc.number} is "${issue.doc.title.slice(0, 60)}"`);
    }
  }
  for (const channel of rows('channels').filter((c) => kept(c, 'projectId'))) {
    const top = rows('messages').filter((m) => m.doc.channelId === channel.id && !m.doc.parentId && m.doc.deletedAt === undefined);
    if (!top.length) continue;
    const feed = await query(url, token, 'messages:list', { channelId: channel.id, paginationOpts: { numItems: 200, cursor: null } });
    // The feed's first page is the newest messages.
    const newest = top.slice(-Math.min(n, 200));
    const shown = newest.filter((m) => holds(feed, m.id) && holds(feed, m.doc.body)).length;
    check(shown === newest.length, `#${channel.doc.name}: the newest ${newest.length} messages read back with their text (${shown})`);
  }
  for (const doc of sample(rows('docs').filter((d) => !d.doc.archived && kept(d, 'projectId')), n)) {
    const got = await query(url, token, 'docs:get', { docId: doc.id }).catch((e) => ({ error: e.message }));
    // A page with no title is known by its id.
    check(holds(got, doc.doc.title || doc.id), `page "${(doc.doc.title || doc.id).slice(0, 60)}" opens`);
  }
  return { lines, problems };
}

/**
 * kit.json verifies against the key atlas-kit.mjs pins (atlas-kit.mjs verifyManifest), and with `files` (a
 * folder holding the files as served) each file matches its SHA-256 in it, as a device checks before it runs one.
 */
export function checkKit(json, sig, kitScript, files) {
  const pinned = /KIT_PUBLIC_KEY = '([A-Za-z0-9+/=]+)'/.exec(kitScript)?.[1];
  if (!pinned) return { lines: [], problems: ['atlas-kit.mjs pins no KIT_PUBLIC_KEY'] };
  const key = createPublicKey({ key: Buffer.from(pinned, 'base64'), format: 'der', type: 'spki' });
  const ok = verify(null, json, key, Buffer.from(sig.toString('utf8').trim(), 'base64'));
  let manifest = null;
  try {
    manifest = JSON.parse(json.toString('utf8'));
  } catch {
    // Reported below.
  }
  const problems = [];
  if (!ok) problems.push('kit.json is not signed with the key atlas-kit.mjs pins: devices will refuse it');
  if (!manifest?.version || !manifest?.files) problems.push('kit.json is not a kit manifest');
  if (files && manifest?.files) {
    for (const [name, digest] of Object.entries(manifest.files)) {
      const file = path.join(files, path.basename(name));
      if (!fs.existsSync(file)) problems.push(`${name}: not served`);
      else if (createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== digest) problems.push(`${name}: served bytes do not match kit.json`);
    }
  }
  return { lines: ok && manifest ? [`kit ${manifest.version}: ${Object.keys(manifest.files).length} files, signed ${manifest.signedAt}, verifies against the pinned key`] : [], problems };
}

/** /api/health's answer says writes are frozen (`--frozen`) or not. */
export function checkHealth(text, wantFrozen) {
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    return { lines: [], problems: [`/api/health did not answer JSON: ${text.slice(0, 200)}`] };
  }
  const frozen = body.frozen === true;
  const problems = [];
  // The core's health says its mode and whether it is fenced; the legacy app's never does.
  if ('mode' in body || 'readOnly' in body) return { lines: [], problems: ["this is KRNL OS's core answering, not the legacy app: the address (or DNS) points at the core"] };
  if (body.ok !== true) problems.push(`/api/health is not ok: ${text.slice(0, 200)}`);
  if (frozen !== wantFrozen) problems.push(wantFrozen ? 'writes are NOT frozen: /api/health has no "frozen": true' : 'writes are still frozen: /api/health says "frozen": true');
  return { lines: [`/api/health: ok ${body.ok}, frozen ${frozen}, commit ${body.commit ?? 'unknown'}`], problems };
}

function option(argv, name, required = true) {
  const i = argv.indexOf(name);
  if (i < 0 || !argv[i + 1] || argv[i + 1].startsWith('--')) {
    if (required) throw new Usage(`${name} is needed`);
    return undefined;
  }
  return argv[i + 1];
}

export async function main(argv) {
  const [command, ...rest] = argv;
  let out;
  switch (command) {
    case 'footer':
      out = footerSummary(readExport(option(rest, '--export')));
      break;
    case 'counts': {
      const exported = readExport(option(rest, '--export'));
      const report = parseImportReport(fs.readFileSync(option(rest, '--import'), 'utf8'));
      out = compareCounts(exported.footer, report);
      if (rest.includes('--hosted-move')) {
        const hosted = compareHosted(exported, report);
        out.lines.push(...hosted.lines);
        out.problems.push(...hosted.problems);
      }
      const inbox = option(rest, '--inbox', false);
      if (inbox) {
        const archive = JSON.parse(gunzipSync(fs.readFileSync(inbox)).toString('utf8'));
        const more = compareInbox(archive, JSON.parse(fs.readFileSync(option(rest, '--inbox-import'), 'utf8')));
        out = { lines: [...out.lines, ...more.lines], problems: [...out.problems, ...more.problems] };
      }
      break;
    }
    case 'spot': {
      const token = fs.readFileSync(option(rest, '--token-file'), 'utf8').trim();
      const n = Number(option(rest, '--sample', false) ?? 25);
      out = await spotCheck(readExport(option(rest, '--export')), option(rest, '--url').replace(/\/$/, ''), token, n);
      break;
    }
    case 'kit':
      out = checkKit(fs.readFileSync(option(rest, '--json')), fs.readFileSync(option(rest, '--sig')), fs.readFileSync(option(rest, '--kit-script'), 'utf8'), option(rest, '--files', false));
      break;
    case 'health':
      if (rest.includes('--frozen') === rest.includes('--not-frozen')) throw new Usage('health takes --frozen or --not-frozen');
      out = checkHealth(fs.readFileSync(option(rest, '--file'), 'utf8'), rest.includes('--frozen'));
      break;
    default:
      throw new Usage(`unknown check ${JSON.stringify(command)}: footer, counts, spot, kit or health`);
  }
  for (const line of out.lines) console.log(line);
  for (const p of out.problems) console.log(`FAILED  ${p}`);
  console.log(out.problems.length ? `\n${out.problems.length} checks failed.` : '\nEvery check held.');
  return out.problems.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (e) => {
      console.error(`check: ${e.message}`);
      process.exit(e instanceof Usage ? 2 : 1);
    },
  );
}

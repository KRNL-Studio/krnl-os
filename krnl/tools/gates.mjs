#!/usr/bin/env node
// Which verification gates (G0 to G3 in the master spec) a pull request has evidence for.
//
//   node krnl/tools/gates.mjs [PR number | branch] [--body FILE] [--require G0,G1,G2,G3] [--json]
//
// With no PR or branch it uses the current branch's pull request. It reads GitHub through `gh`, in
// the repository of the current directory (or GH_REPO). --body reads the description from FILE
// instead, to check a draft before pasting it in.
//
//   G0 Build   Core CI's jobs passed on the head commit (Linux, Mac and Windows), and Hub CI's if
//              hub/ changed.
//   G1 Parity  The description carries the side-by-side runner's table and last line, every call
//              matched, and every module script the pull request adds or changes is in the table.
//   G2 Tests   The description says "hub/convex/x.test.ts: N of M ported" for each test file
//              ported, and M is the number of cases that file has at the head commit.
//   G3 Live    The description has screenshots.
//
// It finds evidence; it does not judge it. A gate's "yes" means the evidence is there and says
// what it should, not that someone has read it. --require exits 1 unless every gate named is yes.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const GATES = { G0: 'Build', G1: 'Parity', G2: 'Tests', G3: 'Live' };
const CORE_LINKER_TRIAL = 'Core CI mold trial';
// The jobs G0 needs from .github/workflows/krnl-ci.yml, by name. A renamed job shows as missing.
const CORE_JOBS = [
  'core checks (fmt, clippy)',
  'core tests',
  'desktop shell (clippy)',
  'mac (build, test)',
  'windows (check)',
];
// Files in krnl/tools/side-by-side/ that are not module scripts.
const HARNESS_CODE = new Set(['lib', 'run', 'setup']);

function usage(why) {
  console.error(`${why}\nusage: gates.mjs [PR number | branch] [--body FILE] [--require G0,G1,G2,G3] [--json]`);
  process.exit(2);
}

const argv = process.argv.slice(2);
let target;
let required = [];
let asJson = false;
let bodyFile;
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--json') asJson = true;
  else if (argv[i] === '--body') {
    bodyFile = argv[++i];
    if (!bodyFile) usage('--body needs a file');
  }
  else if (argv[i] === '--require') {
    required = (argv[++i] ?? '').split(',').filter(Boolean);
    if (!required.length) usage('--require needs gates, like G0,G1');
    const unknown = required.filter((g) => !GATES[g]);
    if (unknown.length) usage(`no gate ${unknown.join(', ')}: this script reports ${Object.keys(GATES).join(', ')}`);
  } else if (argv[i].startsWith('--')) usage(`unknown option ${argv[i]}`);
  else if (target === undefined) target = argv[i];
  else usage(`one pull request or branch at a time, not ${target} and ${argv[i]}`);
}

function sh(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    throw new Error(`${cmd} ${args[0]} failed: ${(e.stderr || e.message).trim()}`);
  }
}
process.on('uncaughtException', (e) => {
  console.error(e.message);
  process.exit(2);
});
const api = (path) => JSON.parse(sh('gh', ['api', path]));

const repo = JSON.parse(sh('gh', ['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner;
const number = /^\d+$/.test(target ?? '')
  ? Number(target)
  : JSON.parse(sh('gh', ['pr', 'view', ...(target === undefined ? [] : [target]), '--json', 'number'])).number;

const [owner, name] = repo.split('/');
const query = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      url title state body headRefName headRefOid createdAt lastEditedAt
      commits(last: 1) { nodes { commit { committedDate } } }
    }
  }
}`;
const pr = JSON.parse(
  sh('gh', ['api', 'graphql', '-f', `query=${query}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${number}`]),
).data.repository.pullRequest;
const head = pr.headRefOid;
const body = bodyFile === undefined ? (pr.body ?? '') : fs.readFileSync(bodyFile, 'utf8');
// [status, path] of every file the pull request changes.
const files = sh('gh', ['api', '--paginate', `repos/${repo}/pulls/${number}/files?per_page=100`, '--jq', '.[] | [.status, .filename] | @tsv'])
  .split('\n')
  .filter(Boolean)
  .map((l) => l.split('\t'));
const changed = files.map(([, path]) => path);

// The worst status wins when a gate has several parts.
const RANK = ['yes', 'waiting', 'no', 'fails'];
const worst = (statuses) => statuses.reduce((a, b) => (RANK.indexOf(b) > RANK.indexOf(a) ? b : a), 'yes');

const seconds = (job) => (Date.parse(job.completed_at) - Date.parse(job.started_at)) / 1000;
const duration = (s) => (s >= 60 ? `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s` : `${Math.round(s)}s`);

/** One workflow's latest run on the head commit: whether the jobs it needs (all of them when none are named) passed. */
function workflow(runs, workflowName, needed) {
  const run = runs.filter((r) => r.name === workflowName).sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  if (!run) return { status: 'no', lines: [`${workflowName} has not run on ${head.slice(0, 7)}.`] };
  const jobs = api(`repos/${repo}/actions/runs/${run.id}/jobs?per_page=100`).jobs;
  const wanted = needed ?? jobs.filter((j) => j.conclusion !== 'skipped').map((j) => j.name);
  const lines = [`${workflowName} run ${run.id}, attempt ${run.run_attempt}:`];
  const statuses = [];
  for (const jobName of wanted) {
    const job = jobs.find((j) => j.name === jobName);
    if (!job) {
      statuses.push('no');
      lines.push(`  ${jobName}: not in this run (the branch's workflow may predate it; merge main)`);
    } else if (job.status !== 'completed') {
      statuses.push('waiting');
      lines.push(`  ${jobName}: ${job.status.replace('_', ' ')}`);
    } else if (job.conclusion === 'success') {
      statuses.push('yes');
      lines.push(`  ${jobName}: passed in ${duration(seconds(job))}`);
    } else {
      statuses.push('fails');
      lines.push(`  ${jobName}: ${job.conclusion}`);
    }
  }
  return { status: worst(statuses), lines };
}

function g0() {
  const core = changed.some((f) => f.startsWith('krnl/') || f === '.github/workflows/krnl-ci.yml');
  const hub = changed.some((f) => f.startsWith('hub/'));
  if (!core && !hub) return { status: 'yes', lines: ['Nothing in krnl/ or hub/ changed, so there is nothing to build.'] };
  const runs = api(`repos/${repo}/actions/runs?head_sha=${head}&per_page=100`).workflow_runs;
  const parts = [];
  if (core) parts.push(workflow(runs.filter((run) => run.display_title !== CORE_LINKER_TRIAL), 'Core CI', CORE_JOBS));
  if (hub) parts.push(workflow(runs, 'Hub CI', null));
  return { status: worst(parts.map((p) => p.status)), lines: parts.flatMap((p) => p.lines) };
}

function g1() {
  const lines = body.split(/\r?\n/);
  const summary = body.match(/(\d+) of (\d+) calls answered the same/);
  const table = new Map();
  const start = lines.findIndex((l) => /^\s*module\s+calls\s+same\s*$/.test(l));
  if (start >= 0) {
    for (const l of lines.slice(start + 1)) {
      const row = l.match(/^\s*([A-Za-z]\w*)\s+(\d+)\s+(\d+)(\s+DIFFERS)?\s*$/);
      if (!row) break;
      if (row[1] !== 'all') table.set(row[1], { calls: Number(row[2]), same: Number(row[3]) });
    }
  }
  const scripts = files
    .filter(([status]) => status !== 'removed')
    .map(([, path]) => path.match(/^krnl\/tools\/side-by-side\/([^/]+)\.mjs$/)?.[1])
    .filter((m) => m && !HARNESS_CODE.has(m));
  if (!summary) {
    const why = scripts.length ? `, though it changes the scripts for ${scripts.join(', ')}` : '';
    return { status: 'no', lines: [`The description has no side-by-side result ("N of M calls answered the same")${why}.`] };
  }
  const [same, total] = [Number(summary[1]), Number(summary[2])];
  const out = [`${same} of ${total} calls answered the same.`];
  const differs = [...table].filter(([, t]) => t.same !== t.calls);
  // The table is by the called function's module, so a script whose calls belong to other modules
  // (rpc.mjs calls nothing:here) is not in it by name. Worth a look, not a failure.
  const absent = scripts.filter((m) => !table.has(m));
  if (table.size) out.push(`  ${[...table].map(([m, t]) => `${m} ${t.same}/${t.calls}`).join(', ')}`);
  else out.push('  The per-module table is not in the description.');
  for (const [m, t] of differs) out.push(`  ${m}: ${t.calls - t.same} of ${t.calls} differ`);
  if (absent.length) out.push(`  Scripts this pull request changes that are not a module in the table: ${absent.join(', ')}`);
  out.push('  Intended differences and their reasons are for the reader to check.');
  const status = same !== total || differs.length ? 'fails' : !table.size ? 'no' : 'yes';
  return { status, lines: out };
}

/** Test cases declared in a TypeScript test file: test(...), it(...), and their .each, .skip and similar forms, once each. */
const casesIn = (source) => (source.match(/(?:^|[^.\w$])(?:it|test)(?:\.(?:skip|only|todo|concurrent|fails|each))*[(`]/gm) ?? []).length;

function g2() {
  const claims = [...body.matchAll(/(hub\/convex\/[\w./-]+\.test\.ts)[\s`*:|,-]*(\d+) of (\d+)(?: cases| tests)? ported/gi)];
  if (!claims.length) {
    return { status: 'no', lines: ['The description has no "hub/convex/x.test.ts: N of M ported" line.'] };
  }
  const statuses = [];
  const out = [`${claims.length} test file${claims.length === 1 ? '' : 's'} named in the description:`];
  for (const [, path, n, m] of claims) {
    let source;
    try {
      source = Buffer.from(api(`repos/${repo}/contents/${path}?ref=${head}`).content, 'base64').toString('utf8');
    } catch {
      statuses.push('fails');
      out.push(`  ${path}: not in the repository at ${head.slice(0, 7)}`);
      continue;
    }
    const cases = casesIn(source);
    const [ported, of] = [Number(n), Number(m)];
    if (of !== cases) {
      statuses.push('fails');
      out.push(`  ${path}: the description says ${ported} of ${of}, but the file has ${cases} cases`);
    } else if (ported > of) {
      statuses.push('fails');
      out.push(`  ${path}: ${ported} of ${of} is more than the file has`);
    } else {
      statuses.push('yes');
      out.push(`  ${path}: ${ported} of ${of} ported${ported < of ? '; the description should give a reason for each skipped' : ''}`);
    }
  }
  out.push('  Whether the ported tests pass is G0 (cargo test).');
  return { status: worst(statuses), lines: out };
}

function g3() {
  // Bots append footers with badge images (<!-- codesmith:footer --> ... <!-- /codesmith:footer -->).
  const written = body.replace(/<!--\s*([\w-]+):footer\s*-->[\s\S]*?<!--\s*\/\1:footer\s*-->/g, '');
  // An image in the description, or a link to an image file.
  const images = (written.match(/!\[[^\]]*\]\([^)\s]+[^)]*\)|<img\s[^>]*src=|\]\([^)\s]+\.(?:png|jpe?g|webp|gif)\)/gi) ?? []).length;
  if (!images) return { status: 'no', lines: ['The description has no screenshots.'] };
  return { status: 'yes', lines: [`${images} screenshot${images === 1 ? '' : 's'} in the description. Whether they show the desktop window is for the reader to check.`] };
}

const gates = { G0: g0(), G1: g1(), G2: g2(), G3: g3() };
const edited = pr.lastEditedAt ?? pr.createdAt;
const committed = pr.commits.nodes[0]?.commit.committedDate;
const note = bodyFile === undefined && committed && edited < committed
  ? `The description was last edited (${edited}) before the head commit (${committed}), so its evidence may predate it.`
  : null;

if (asJson) {
  console.log(JSON.stringify({ pr: { repo, number, url: pr.url, title: pr.title, state: pr.state, branch: pr.headRefName, head }, gates, note }, null, 1));
} else {
  console.log(`${repo}#${number}  ${pr.title}`);
  console.log(`${pr.headRefName} at ${head.slice(0, 7)}, ${pr.state.toLowerCase()}\n`);
  for (const [gate, { status, lines }] of Object.entries(gates)) {
    const label = `${gate} ${GATES[gate]}`.padEnd(10);
    console.log(`${label}  ${status.padEnd(7)}  ${lines[0]}`);
    for (const l of lines.slice(1)) console.log(`${' '.repeat(21)}${l}`);
  }
  if (note) console.log(`\n${note}`);
}

const unmet = required.filter((g) => gates[g].status !== 'yes');
if (unmet.length) {
  if (!asJson) console.log(`\nRequired but not yes: ${unmet.join(', ')}`);
  process.exit(1);
}

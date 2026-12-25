#!/usr/bin/env node
// Which verification gates (build and screenshots) a pull request has evidence for.
//
//   node krnl/tools/gates.mjs [PR number | branch] [--body FILE] [--require G0,G3] [--json]
//
// With no PR or branch it uses the current branch's pull request. It reads GitHub through `gh`, in
// the repository of the current directory (or GH_REPO). --body reads the description from FILE
// instead, to check a draft before pasting it in.
//
//   G0 Build   Core CI (Linux and Windows) and Mac check passed on the head commit, and Hub CI if
//              hub/ changed. A pull request does not start Mac check: run it by hand on the branch.
//   G3 Live    The description has screenshots.
//
// It finds evidence; it does not judge it. A gate's "yes" means the evidence is there and says
// what it should, not that someone has read it. --require exits 1 unless every gate named is yes.

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const GATES = { G0: 'Build', G3: 'Live' };
// The jobs G0 needs from .github/workflows/krnl-ci.yml, by name. A renamed job shows as missing.
const CORE_JOBS = [
  'core checks (fmt, clippy)',
  'core checks (test identities)',
  'core tests',
  'core tests (krnl-api 1/2)',
  'core tests (krnl-api 2/2)',
  'desktop shell (clippy)',
  'windows (check)',
];
// And from .github/workflows/krnl-mac.yml.
const MAC_JOBS = ['mac (build, test, desktop smoke)'];
function usage(why) {
  console.error(`${why}\nusage: gates.mjs [PR number | branch] [--body FILE] [--require G0,G3] [--json]`);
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
    if (!required.length) usage('--require needs gates, like G0,G3');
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
  if (core) parts.push(workflow(runs, 'Core CI', CORE_JOBS), workflow(runs, 'Mac check', MAC_JOBS));
  if (hub) parts.push(workflow(runs, 'Hub CI', null));
  return { status: worst(parts.map((p) => p.status)), lines: parts.flatMap((p) => p.lines) };
}

function g3() {
  // Bots append footers with badge images (<!-- codesmith:footer --> ... <!-- /codesmith:footer -->).
  const written = body.replace(/<!--\s*([\w-]+):footer\s*-->[\s\S]*?<!--\s*\/\1:footer\s*-->/g, '');
  // An image in the description, or a link to an image file.
  const images = (written.match(/!\[[^\]]*\]\([^)\s]+[^)]*\)|<img\s[^>]*src=|\]\([^)\s]+\.(?:png|jpe?g|webp|gif)\)/gi) ?? []).length;
  if (!images) return { status: 'no', lines: ['The description has no screenshots.'] };
  return { status: 'yes', lines: [`${images} screenshot${images === 1 ? '' : 's'} in the description. Whether they show the desktop window is for the reader to check.`] };
}

const gates = { G0: g0(), G3: g3() };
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

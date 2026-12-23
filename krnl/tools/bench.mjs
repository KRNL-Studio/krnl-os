#!/usr/bin/env node
/* Query latency on about 10,000 rows, over HTTP, against either backend.

     node krnl/tools/bench.mjs --base URL --token TOKEN [--issues 10000] [--messages 10000] [--runs 30] [--out FILE]

   It makes a workspace with one project and one channel, adds the issues and messages through the
   normal functions (64 calls a request, as the UI batches them), then times the calls the issues
   and chat pages make. With --pid it also samples that process's resident memory. */

import fs from 'node:fs';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const BASE = arg('--base');
const TOKEN = arg('--token');
const ISSUES = Number(arg('--issues', 10000));
const MESSAGES = Number(arg('--messages', 10000));
const RUNS = Number(arg('--runs', 30));
const PID = arg('--pid');
const OUT = arg('--out');
if (!BASE || !TOKEN) {
  console.error('usage: bench.mjs --base URL --token TOKEN [--issues N] [--messages N] [--runs N] [--pid PID] [--out FILE]');
  process.exit(2);
}

// Today's backend limits calls per person per minute (1,200). A refused batch ran nothing, so it
// waits as told and sends it again; the time spent waiting is left out of every timing.
let waited = 0;
// It also gives up on a call that keeps conflicting with others in its batch (many creates in one
// project all take the next issue number). Such a call ran nothing either, so it is sent again.
let resent = 0;

async function send(calls) {
  let res;
  for (;;) {
    res = await fetch(`${BASE}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ calls }),
    });
    if (res.status !== 429) break;
    const wait = Math.max(1, Number(res.headers.get('retry-after')) || 1) * 1000;
    const t = performance.now();
    await new Promise((f) => setTimeout(f, wait));
    waited += performance.now() - t;
  }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return (await res.json()).results;
}

async function rpc(calls) {
  const out = new Array(calls.length);
  let todo = calls.map((_, i) => i);
  for (let round = 0; todo.length; round++) {
    const results = await send(todo.map((i) => calls[i]));
    const again = [];
    results.forEach((r, k) => {
      const i = todo[k];
      if (r.status === 'success') out[i] = r.value;
      else if (round < 20 && /"code":"conflict"/.test(r.errorMessage ?? '')) again.push(i);
      else throw new Error(`${calls[i].path}: ${r.errorMessage}`);
    });
    resent += again.length;
    todo = again;
  }
  return out;
}
const one = async (kind, path, args) => (await rpc([{ kind, path, args }]))[0];

function rss() {
  if (!PID) return null;
  try {
    const status = fs.readFileSync(`/proc/${PID}/status`, 'utf8');
    return Number(/VmRSS:\s+(\d+) kB/.exec(status)[1]) / 1024;
  } catch {
    return null;
  }
}

const pct = (xs, p) => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))];
};

async function time(label, f) {
  const ms = [];
  for (let i = 0; i < RUNS; i++) {
    const t = performance.now();
    const before = waited;
    await f(i);
    ms.push(performance.now() - t - (waited - before));
  }
  const out = { label, p50: +pct(ms, 50).toFixed(1), p95: +pct(ms, 95).toFixed(1), max: +Math.max(...ms).toFixed(1) };
  console.log(`${label.padEnd(44)} p50 ${String(out.p50).padStart(7)} ms   p95 ${String(out.p95).padStart(7)} ms`);
  return out;
}

const startRss = rss();
await one('mutation', 'users:ensure', { name: 'Bench', email: 'bench@atlas.test' });
const ws = await one('mutation', 'workspaces:create', { name: 'Bench' });
const project = await one('mutation', 'projects:create', { workspaceId: ws, name: 'Bench' });
const channel = await one('mutation', 'channels:create', { workspaceId: ws, projectId: project, name: 'bench' });

const statuses = ['backlog', 'todo', 'in_progress', 'in_review', 'done', 'canceled'];
let t = performance.now();
for (let i = 0; i < ISSUES; i += 64) {
  const n = Math.min(64, ISSUES - i);
  await rpc(Array.from({ length: n }, (_, j) => ({ kind: 'mutation', path: 'issues:create', args: { projectId: project, title: `Issue number ${i + j}: tidy the launch checklist`, status: statuses[(i + j) % statuses.length], priority: (i + j) % 5 } })));
}
const seedIssues = performance.now() - t;
t = performance.now();
for (let i = 0; i < MESSAGES; i += 64) {
  const n = Math.min(64, MESSAGES - i);
  await rpc(Array.from({ length: n }, (_, j) => ({ kind: 'mutation', path: 'messages:deliver', args: { channelId: channel, body: `Message ${i + j}: here is where the launch stands today.`, needsReply: false } })));
}
const seedMessages = performance.now() - t;
console.log(`seeded ${ISSUES} issues in ${(seedIssues / 1000).toFixed(1)} s and ${MESSAGES} messages in ${(seedMessages / 1000).toFixed(1)} s${waited ? `, ${(waited / 1000).toFixed(0)} s of it waiting on the rate limit` : ''}${resent ? `, ${resent} calls sent again after a conflict` : ''}`);
const seededRss = rss();

const list = await one('query', 'issues:list', { projectId: project, closedLimit: 200 });
const someIssue = list.rows[Math.floor(list.rows.length / 2)].issue._id;
const page = await one('query', 'messages:list', { channelId: channel, paginationOpts: { cursor: null, numItems: 40 } });

const results = [];
results.push(await time(`issues:list (${list.rows.length} rows back)`, () => one('query', 'issues:list', { projectId: project, closedLimit: 200 })));
results.push(await time('issues:get', () => one('query', 'issues:get', { issueId: someIssue })));
results.push(await time('issues:activity (50)', () => one('query', 'issues:activity', { issueId: someIssue, paginationOpts: { cursor: null, numItems: 50 } })));
results.push(await time('messages:list (newest 40)', () => one('query', 'messages:list', { channelId: channel, paginationOpts: { cursor: null, numItems: 40 } })));
results.push(await time('messages:list (40, deep cursor)', () => one('query', 'messages:list', { channelId: channel, paginationOpts: { cursor: page.continueCursor, numItems: 40 } })));
results.push(await time('workspaces:get', () => one('query', 'workspaces:get', { workspaceId: ws })));
results.push(await time('messages:deliver', (i) => one('mutation', 'messages:deliver', { channelId: channel, body: `timed ${i}`, needsReply: false })));
results.push(await time('issues:create', (i) => one('mutation', 'issues:create', { projectId: project, title: `timed ${i}`, status: 'todo', priority: 0 })));
results.push(await time('issues:update (status)', (i) => one('mutation', 'issues:update', { issueId: someIssue, status: i % 2 ? 'todo' : 'in_progress' })));
results.push(await time('chat page load (6 queries, one request)', () =>
  rpc([
    { kind: 'query', path: 'workspaces:get', args: { workspaceId: ws } },
    { kind: 'query', path: 'messages:channel', args: { channelId: channel } },
    { kind: 'query', path: 'messages:list', args: { channelId: channel, paginationOpts: { cursor: null, numItems: 40 } } },
    { kind: 'query', path: 'members:mentionable', args: { workspaceId: ws } },
    { kind: 'query', path: 'inbox:unreadCount', args: { workspaceId: ws } },
    { kind: 'query', path: 'users:me', args: {} },
  ]),
));
const busyRss = rss();
const summary = { base: BASE, issues: ISSUES, messages: MESSAGES, runs: RUNS, seedIssuesMs: Math.round(seedIssues), seedMessagesMs: Math.round(seedMessages), rssMb: { start: startRss, seeded: seededRss, afterQueries: busyRss }, results };
if (PID) console.log(`resident memory: start ${startRss?.toFixed(0)} MB, seeded ${seededRss?.toFixed(0)} MB, after queries ${busyRss?.toFixed(0)} MB`);
if (OUT) fs.writeFileSync(OUT, JSON.stringify(summary, null, 1));

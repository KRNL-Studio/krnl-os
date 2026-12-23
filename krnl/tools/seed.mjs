#!/usr/bin/env node
/* Fill a workspace with a lot of varied, made-up work, for measuring on something like a real one.

     node krnl/tools/seed.mjs --db PATH [--size small|medium|large] [--hosted] [--files-mb N] [--seed N]
                              [--bin PATH] [--key-hex HEX]
     node krnl/tools/seed.mjs --base URL --token TOKEN [--size ...] [--files-mb N] [--seed N]

   With --db it makes a new database: it starts krnl-serve on it (krnl/target/release/krnl-serve, or
   --bin), fills it, and stops the core cleanly. Open it again with the key it prints. With --base it
   fills a core that is already running; start that one with ATLAS_RPC_LIMIT=1000000, or it waits out
   the limit on calls a minute.

   Everything goes through the functions the app itself calls, so rows, search words, activity,
   revisions and notifications are as the app would have left them. Issues, comments, pages with
   history, tables, chat with threads, canvases, folders, AI history and files are all there. The same
   --seed gives the same work each time. No person or company in it is real.

   Sizes, as the database file of a hosted core: small is about 25 MB, medium about 120 MB, large about
   500 MB. --hosted makes such a file: no change log for sync, and no files, as their bytes live in
   object storage on KRNL Cloud. Without it the file is a computer's: about 1.7 times as large, plus the files.

   Everything is made now, so nothing is old, and no agent has done a run. Photos and PDFs are noise of a
   usual size, so they do not draw. */

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** A key for made-up data only. */
export const SEED_KEY = '5eed'.repeat(16);

/** What `large` holds. The other sizes are a share of it. */
const LARGE = {
  projects: 12,
  folders: 4,
  agents: 5,
  channels: 36,
  messages: 20_000,
  issues: 5_000,
  pages: 700,
  tables: 12,
  rows: 12_000,
  boards: 40,
  sessions: 300,
  filesMb: 160,
};
const SHARE = { small: 0.05, medium: 0.25, large: 1 };

/** How much of everything `size` holds. A small workspace still has some of each. */
export function plan(size, filesMb) {
  const share = SHARE[size];
  if (!share) throw new Error(`--size is small, medium or large, not ${size}`);
  const of = (n, least) => Math.max(least, Math.round(n * share));
  return {
    projects: of(LARGE.projects, 3),
    folders: LARGE.folders,
    agents: of(LARGE.agents, 2),
    channels: of(LARGE.channels, 6),
    messages: of(LARGE.messages, 100),
    issues: of(LARGE.issues, 50),
    pages: of(LARGE.pages, 20),
    tables: of(LARGE.tables, 3),
    rows: of(LARGE.rows, 100),
    boards: of(LARGE.boards, 3),
    sessions: of(LARGE.sessions, 10),
    filesMb: filesMb ?? of(LARGE.filesMb, 1),
  };
}

/** A small, fast generator (mulberry32), so one seed always gives the same workspace. */
export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const COMMON = `the a to of and in for on is with that it we this be as at by from or an are not have was but
 if they can will has one all when there which their up out so what about into than them only some time then no
 new now more after also first over even most where before must through back way any our each other same`
  .split(/\s+/);
const WORK = `launch checklist invoice draft review budget meeting deadline customer order supplier delivery stock
 garden kitchen harvest workshop schedule route map budget report contract window door lamp paint timber brick
 engine sensor battery circuit panel server database page table board canvas folder file search filter export
 import sync backup restore upgrade release branch merge test failure timeout retry queue worker session token
 password reset email reminder calendar event ticket seat venue poster banner photo video caption headline copy
 translation glossary survey answer question interview note summary decision risk owner estimate scope milestone
 quarter forecast revenue refund discount price plan trial account profile avatar theme colour font margin border
 header footer sidebar menu button toggle slider dialogue toast banner icon label badge chart graph axis legend
 weather river bridge station platform ticket harbour ferry island forest trail summit valley meadow orchard`
  .split(/\s+/);
const VERBS = `tidy fix check write draft move rename measure plan review split merge test ship paint order book
 update replace remove restore explain compare count sort collect print send`
  .split(/\s+/);
const SOUNDS = 'ba be bo da de do fa fe ga go ka ke ko la le lo ma me mo na ne no pa pe po ra re ro sa se so ta te to va vo'.split(' ');

/** Writes text the way people do: a few words very often, and a long tail of rare ones. */
export function writer(rnd) {
  const int = (n) => Math.floor(rnd() * n);
  const pick = (list) => list[int(list.length)];
  // The rare words: product names, codes, terms of a trade. Search keeps an entry for each.
  const rare = Array.from({ length: 6000 }, () => Array.from({ length: 2 + int(3) }, () => pick(SOUNDS)).join(''));
  const word = () => {
    const r = rnd();
    if (r < 0.5) return COMMON[Math.floor(COMMON.length * rnd() ** 2)];
    if (r < 0.9) return pick(WORK);
    return rare[Math.floor(rare.length * rnd() ** 3)];
  };
  const words = (n) => Array.from({ length: n }, word).join(' ');
  const cap = (s) => s[0].toUpperCase() + s.slice(1);
  const sentence = () => `${cap(words(5 + int(14)))}${pick(['.', '.', '.', '.', '?', '.', '!'])}`;
  const prose = (chars) => {
    let out = sentence();
    while (out.length < chars) out += ` ${sentence()}`;
    return out;
  };
  const title = () => cap(`${pick(VERBS)} the ${pick(WORK)} ${pick(WORK)}`);
  /** About `chars` of Markdown, with every kind of block people use. */
  const markdown = (chars) => {
    const blocks = [
      () => `## ${title()}`,
      () => prose(120 + int(500)),
      () => prose(120 + int(500)),
      () => prose(120 + int(500)),
      () => Array.from({ length: 2 + int(6) }, () => `- ${sentence()}`).join('\n'),
      () => Array.from({ length: 2 + int(5) }, (_, i) => `${i + 1}. ${sentence()}`).join('\n'),
      () => Array.from({ length: 2 + int(5) }, () => `- [${rnd() < 0.5 ? 'x' : ' '}] ${title()}`).join('\n'),
      () => `> ${sentence()}`,
      () => `\`\`\`js\nconst ${pick(WORK)} = ${int(1000)};\n// ${sentence()}\n\`\`\``,
      () => `| ${pick(WORK)} | ${pick(WORK)} |\n| --- | --- |\n${Array.from({ length: 2 + int(4) }, () => `| ${words(2)} | ${int(9000)} |`).join('\n')}`,
      () => `${words(6)} **${words(2)}** ${words(4)} [${words(2)}](https://example.com/${pick(rare)}).`,
    ];
    let out = pick(blocks)();
    while (out.length < chars) out += `\n\n${pick(blocks)()}`;
    return out;
  };
  /** A length: mostly near `usual`, sometimes many times longer. */
  const length = (usual) => Math.round(usual * (0.3 + 1.2 * rnd() + (rnd() < 0.04 ? 12 * rnd() : 0)));
  const date = () => new Date(Date.UTC(2026, int(12), 1 + int(28))).toISOString().slice(0, 10);
  return { int, pick, word, words, cap, sentence, prose, title, markdown, length, date, rnd };
}

/** Calls to one core, 64 to a request as the app batches them. */
export function client(base, token, { get = fetch, wait = (ms) => new Promise((go) => setTimeout(go, ms)) } = {}) {
  const headers = { authorization: `Bearer ${token}` };
  const send = async (calls) => {
    for (;;) {
      const res = await get(`${base}/api/rpc`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ calls }),
      });
      if (res.status === 429) {
        await wait(Math.max(1, Number(res.headers.get('retry-after')) || 1) * 1000);
        continue;
      }
      if (!res.ok) throw new Error(`/api/rpc answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return (await res.json()).results.map((r, i) => {
        if (r.status !== 'success') throw new Error(`${calls[i].path}: ${r.errorMessage}`);
        return r.value;
      });
    }
  };
  /** Every call, in order, at most 64 calls and about 1 MB to a request. */
  const all = async (kind, name, list) => {
    const out = [];
    let batch = [];
    let size = 0;
    const flush = async () => {
      if (batch.length) out.push(...(await send(batch)));
      batch = [];
      size = 0;
    };
    for (const args of list) {
      batch.push({ kind, path: name, args });
      size += JSON.stringify(args).length;
      if (batch.length === 64 || size > 1_000_000) await flush();
    }
    await flush();
    return out;
  };
  const one = async (kind, name, args) => (await all(kind, name, [args]))[0];
  /** Upload `bytes` for a page (`docId`), an issue (`issueId`) or a channel (`channelId`), as the app does. */
  const upload = async (target, name, contentType, bytes) => {
    const ask = async (url, init) => {
      const res = await get(`${base}${url}`, { ...init, headers: { ...headers, ...init.headers } });
      if (!res.ok) throw new Error(`${url} answered ${res.status}: ${(await res.text()).slice(0, 300)}`);
      return res.json();
    };
    const start = { ...target, name, contentType, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
    const { uploadId, uploadKey, chunkBytes } = await ask('/api/attachments/start', { method: 'POST', body: JSON.stringify(start) });
    const key = { 'x-atlas-upload-key': uploadKey };
    for (let n = 0; n * chunkBytes < bytes.length; n++) {
      const body = bytes.subarray(n * chunkBytes, (n + 1) * chunkBytes);
      await ask(`/api/attachments/${uploadId}/chunk/${n}`, { method: 'PUT', headers: key, body });
    }
    return ask(`/api/attachments/${uploadId}/finish`, { method: 'POST', headers: key });
  };
  return { all, one, upload };
}

const STATUSES = ['backlog', 'backlog', 'todo', 'todo', 'in_progress', 'in_review', 'done', 'done', 'done', 'done', 'canceled'];
const LABELS = ['bug', 'copy', 'design', 'garden', 'money', 'people', 'print', 'search', 'speed', 'stock', 'travel', 'website'];
const FILES = [
  { ext: 'png', type: 'image/png', usual: 180_000 },
  { ext: 'jpg', type: 'image/jpeg', usual: 700_000 },
  { ext: 'pdf', type: 'application/pdf', usual: 900_000 },
  { ext: 'csv', type: 'text/csv', usual: 60_000, text: true },
];

const option = (name, color) => ({ id: name.toLowerCase().replace(/ /g, '_'), name, color });

/** The columns of a made-up table. */
function columns() {
  return [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'state', name: 'State', type: 'status', settings: { options: [option('Open', 'gray'), option('Waiting', 'yellow'), option('Closed', 'green')] } },
    { id: 'kind', name: 'Kind', type: 'select', settings: { options: [option('Small', 'blue'), option('Middle', 'purple'), option('Large', 'red')] } },
    { id: 'tags', name: 'Tags', type: 'multi_select', settings: { options: LABELS.map((l) => option(l, 'gray')) } },
    { id: 'due', name: 'Due', type: 'date' },
    { id: 'cost', name: 'Cost', type: 'number' },
    { id: 'count', name: 'Count', type: 'number' },
    { id: 'paid', name: 'Paid', type: 'checkbox' },
    { id: 'link', name: 'Link', type: 'url' },
    { id: 'notes', name: 'Notes', type: 'text' },
  ];
}

/** Make everything `counts` says in a new workspace on `api`, and answer what was made. */
export async function fill(api, counts, { seed = 1, log = () => {} } = {}) {
  const w = writer(random(seed));
  const { int, pick, rnd } = w;
  const started = Date.now();
  const step = (what) => log(`${((Date.now() - started) / 1000).toFixed(0).padStart(5)} s  ${what}`);
  const mutate = (name, list) => api.all('mutation', name, list);
  const times = (n, make) => Array.from({ length: n }, (_, i) => make(i));

  await api.one('mutation', 'users:ensure', { name: 'Seed Owner', email: 'owner@example.com' });
  const workspaceId = await api.one('mutation', 'workspaces:create', { name: 'Made-up workspace' });
  const projects = await mutate('projects:create', times(counts.projects, (i) => ({ workspaceId, name: `${w.cap(pick(WORK))} ${i + 1}` })));
  const folders = {};
  for (const projectId of projects) {
    folders[projectId] = await mutate('folders:create', times(counts.folders, (i) => ({ projectId, name: `${w.cap(pick(WORK))} ${i + 1}` })));
  }
  const { me, channels: first } = await api.one('query', 'workspaces:get', { workspaceId });
  const agent = (i) => ({ workspaceId, name: `Helper ${i + 1}`, level: 'write', projectIds: projects, days: 90 });
  const agents = (await mutate('keys:createWorkspaceKey', times(counts.agents, agent))).map((k) => k.agentId);
  const people = [me._id, ...agents];
  /** A few projects hold most of the work, as they do in life. */
  const project = () => projects[Math.floor(projects.length * rnd() ** 2)];
  const placed = (chance = 0.5) => {
    const projectId = project();
    return rnd() < chance ? { projectId, folderId: pick(folders[projectId]) } : { projectId };
  };

  // The workspace's own general channel is the busiest. Of the others, a third belong to no project.
  const topics = times(counts.channels, (i) => ({ workspaceId, ...(i % 3 ? { projectId: project() } : {}), name: `${pick(WORK)}-${i + 1}`, topic: w.sentence() }));
  const channels = [first.find((c) => c.name === 'general')._id, ...(await mutate('channels:create', topics))];
  const channel = () => channels[Math.floor(channels.length * rnd() ** 2)];
  step(`${projects.length} projects, ${channels.length} channels`);

  // Chat: a tenth start a thread, and replies go to one of the newest threads.
  const threads = [];
  for (let made = 0; made < counts.messages; ) {
    const n = Math.min(640, counts.messages - made);
    const batch = times(n, () => {
      const thread = threads.length && rnd() < 0.3 ? threads[threads.length - 1 - int(Math.min(threads.length, 40))] : null;
      return { channelId: thread?.channelId ?? channel(), ...(thread ? { parentId: thread.id } : {}), body: w.prose(w.length(110)), needsReply: false };
    });
    const sent = await mutate('messages:deliver', batch);
    sent.forEach((m, i) => {
      if (!batch[i].parentId && rnd() < 0.1) threads.push({ id: m.id, channelId: batch[i].channelId });
    });
    made += n;
  }
  step(`${counts.messages} messages`);

  // Issues, then the comments and changes that give them a history.
  const issues = [];
  for (let made = 0; made < counts.issues; ) {
    const n = Math.min(320, counts.issues - made);
    const batch = times(n, () => ({
      ...placed(),
      title: `${w.title()} ${w.words(int(5))}`.trim(),
      description: rnd() < 0.8 ? w.markdown(w.length(500)) : '',
      status: pick(STATUSES),
      priority: int(5),
      ...(rnd() < 0.5 ? { assigneeId: pick(people) } : {}),
      ...(rnd() < 0.25 ? { dueDate: w.date() } : {}),
      labels: times(int(4), () => pick(LABELS)).filter((l, i, all) => all.indexOf(l) === i),
    }));
    for (const [i, made] of (await mutate('issues:create', batch)).entries()) issues.push({ id: made.id, ...batch[i] });
    made += n;
  }
  const some = (list, chance) => list.filter(() => rnd() < chance);
  await mutate('issues:comment', some(issues, 0.4).flatMap((i) => times(1 + int(4), () => ({ issueId: i.id, body: w.prose(w.length(180)) }))));
  await mutate('issues:update', some(issues, 0.4).map((i) => ({ issueId: i.id, priority: (i.priority + 1) % 5 })));
  await mutate('issues:update', some(issues, 0.15).map((i) => ({ issueId: i.id, description: w.markdown(w.length(600)) })));
  step(`${issues.length} issues`);

  // Pages: a tree of them, a few very long, some rewritten many times.
  const pages = [];
  for (let made = 0; made < counts.pages; ) {
    const n = Math.min(64, counts.pages - made);
    const batch = times(n, (i) => {
      const parent = pages.length && rnd() < 0.5 ? pick(pages) : null;
      const place = parent ? { projectId: parent.projectId, parentId: parent.id } : placed();
      return { workspaceId, ...place, title: w.title(), markdown: w.markdown(w.length(3500)), sourceId: `made-up:${seed}:${made + i}`, sourceHash: `${seed}` };
    });
    const ids = (await api.all('action', 'knowledge:importDocument', batch)).map((p) => p.docId);
    for (const [i, id] of ids.entries()) pages.push({ id, projectId: batch[i].projectId });
    made += n;
  }
  for (let round = 1; round <= 5; round++) {
    const list = some(pages, 0.3 / round);
    const now = await api.all('query', 'docs:get', list.map((p) => ({ docId: p.id })));
    await api.all('action', 'docs:write', list.map((p, i) => ({ docId: p.id, mode: 'replace', markdown: w.markdown(w.length(3500)), expectedRevision: now[i].doc.revision })));
  }
  step(`${pages.length} pages`);

  // Tables: one large, the rest smaller.
  const tables = await mutate('databases:create', times(counts.tables, () => ({ workspaceId, ...placed(), name: w.title(), properties: columns() })));
  const row = () => ({
    title: w.title(),
    state: pick(['open', 'waiting', 'closed']),
    kind: pick(['small', 'middle', 'large']),
    tags: some(LABELS, 0.15),
    due: { start: w.date() },
    cost: int(100_000) / 100,
    count: int(500),
    paid: rnd() < 0.5,
    link: `https://example.com/${w.word()}/${int(10_000)}`,
    notes: rnd() < 0.6 ? w.prose(w.length(90)) : '',
  });
  let left = counts.rows;
  for (const [i, databaseId] of tables.entries()) {
    const n = i === tables.length - 1 ? left : Math.ceil(left * 0.3);
    left -= n;
    const ids = [];
    for (let made = 0; made < n; made += 100) {
      ids.push(...(await api.one('mutation', 'databases:rowsAdd', { databaseId, rows: times(Math.min(100, n - made), row) })).ids);
    }
    const edits = some(ids, 0.3).map((rowId) => ({ rowId, values: { state: pick(['open', 'waiting', 'closed']), count: int(500) } }));
    for (let at = 0; at < edits.length; at += 100) await api.one('mutation', 'databases:rowsUpdate', { databaseId, edits: edits.slice(at, at + 100) });
  }
  step(`${counts.rows} rows in ${tables.length} tables`);

  // Canvases of a few to a few hundred cards.
  await mutate('boards:create', times(counts.boards, () => {
    const cards = times(5 + int(60) + (rnd() < 0.1 ? 250 : 0), (i) => ({
      id: `card${i}`,
      x: (i % 12) * 420,
      y: Math.floor(i / 12) * 260,
      width: { mode: 'fixed', value: 380 },
      height: { mode: 'hug' },
      chrome: { background: true, border: true, fill: 'white' },
      components: [{ id: `text${i}`, kind: 'text', text: w.prose(w.length(90)) }],
      children: [],
    }));
    const name = w.title();
    return { workspaceId, ...placed(), name, board: JSON.stringify({ id: 'made-up', name, theme: 'paper', cards, arrows: [], links: [], flow: false }) };
  }));
  step(`${counts.boards} canvases`);

  // The conversations a person has had with their AIs.
  const day = 86_400_000;
  const history = times(counts.sessions, (i) => {
    const startedAt = Date.UTC(2026, 0, 1) + Math.floor((i / counts.sessions) * 340 * day);
    const messages = times(4 + int(40), (n) => ({ role: n % 2 ? 'assistant' : 'user', at: startedAt + n * 60_000, text: n % 2 ? w.markdown(w.length(1400)) : w.prose(w.length(200)) }));
    return { source: 'chatgpt', id: `made-up-${seed}-${i}`, title: w.title(), startedAt, from: 0, messages };
  });
  await mutate('historyWeb:ingestMine', history.map((s) => ({ sessions: [s] })));
  step(`${history.length} AI conversations`);

  // Files on pages, issues and messages. Photos and PDFs do not compress, so their bytes are noise.
  let bytes = 0;
  let files = 0;
  while (bytes < counts.filesMb * 1_000_000) {
    const kind = pick(FILES);
    const size = Math.max(200, w.length(kind.usual));
    const body = kind.text ? Buffer.from(w.prose(size)) : noise(size, rnd);
    const name = `${pick(WORK)}-${files + 1}.${kind.ext}`;
    const where = int(3);
    if (where === 0) await api.upload({ docId: pick(pages).id }, name, kind.type, body);
    else {
      const target = where === 1 ? { issueId: pick(issues).id } : { channelId: channel() };
      const { storageId } = await api.upload(target, name, kind.type, body);
      const list = [{ storageId, name }];
      if (target.issueId) await api.one('mutation', 'attachments:attachToIssue', { issueId: target.issueId, files: list });
      else await api.one('mutation', 'messages:deliver', { channelId: target.channelId, body: w.sentence(), needsReply: false, files: list });
    }
    bytes += body.length;
    files += 1;
  }
  step(`${files} files, ${(bytes / 1e6).toFixed(0)} MB`);
  return { workspaceId, projects, channels, issues: issues.length, pages: pages.length, tables, files, fileBytes: bytes };
}

/** `size` bytes that do not compress. */
export function noise(size, rnd) {
  const out = Buffer.allocUnsafe(size);
  let at = 0;
  for (; at + 4 <= size; at += 4) out.writeUInt32LE(Math.floor(rnd() * 4294967296), at);
  for (; at < size; at++) out[at] = Math.floor(rnd() * 256);
  return out;
}

/** The sign-in of a hosted core's one person here. For made-up data only. */
const HOSTED_TOKEN = 'made-up-token-for-the-seed-tool-only';

/** The settings a hosted core opens with. */
const mode = (hosted) => (hosted ? { KRNL_AUTH_MODE: 'token', KRNL_AUTH_TOKENS: JSON.stringify([{ token: HOSTED_TOKEN, id: 'owner', name: 'Seed Owner', admin: true }]) } : {});

/** Start krnl-serve on `db`, and answer its address, its token and how to stop it. A `hosted` core signs its
 *  person in with a token and keeps no change log for sync, as on KRNL Cloud. */
export async function start(bin, db, key, { hosted = false, env = {} } = {}) {
  const child = spawn(bin, ['--db', db], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, KRNL_DB_KEY_HEX: key, ATLAS_RPC_LIMIT: '1000000', ...mode(hosted), KRNL_INIT: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  // Its log is only worth showing when it fails.
  let logged = '';
  child.stderr.on('data', (chunk) => (logged = (logged + chunk).slice(-2000)));
  const ended = new Promise((resolve) => child.on('exit', (code, signal) => resolve(code ?? signal)));
  const line = await new Promise((resolve, reject) => {
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk;
      if (text.includes('\n')) resolve(text.slice(0, text.indexOf('\n')));
    });
    child.on('error', reject);
    ended.then((why) => reject(new Error(`krnl-serve stopped before it was ready (${why})\n${logged}`)));
  });
  const stop = async () => {
    child.kill('SIGTERM');
    const why = await ended;
    if (why !== 0) throw new Error(`krnl-serve did not stop cleanly (${why})\n${logged}`);
  };
  const said = JSON.parse(line);
  return { ...said, token: said.token ?? HOSTED_TOKEN, pid: child.pid, stop };
}

async function main() {
  const arg = (name, fallback) => {
    const i = process.argv.indexOf(name);
    return i > 0 ? process.argv[i + 1] : fallback;
  };
  const [db, base, token] = [arg('--db'), arg('--base'), arg('--token')];
  if (!db === !(base && token)) {
    console.error('usage: seed.mjs (--db PATH | --base URL --token TOKEN) [--size small|medium|large] [--hosted] [--files-mb N] [--seed N] [--bin PATH] [--key-hex HEX]');
    process.exit(2);
  }
  const files = arg('--files-mb');
  const hosted = process.argv.includes('--hosted');
  const counts = plan(arg('--size', 'medium'), files === undefined ? (hosted ? 0 : undefined) : Number(files));
  const options = { seed: Number(arg('--seed', 1)), log: console.log };
  if (!db) {
    await fill(client(base, token), counts, options);
    return;
  }
  if (fs.existsSync(db)) throw new Error(`${db} is there already: name a new file`);
  const key = arg('--key-hex', SEED_KEY);
  const here = path.dirname(fileURLToPath(import.meta.url));
  const core = await start(arg('--bin', path.join(here, '../target/release/krnl-serve')), db, key, { hosted });
  try {
    await fill(client(core.url, core.token), counts, options);
  } finally {
    await core.stop();
  }
  console.log(`${db} is ${(fs.statSync(db).size / 1e6).toFixed(0)} MB. Open it with:\n  ${Object.entries(mode(hosted)).map(([k, v]) => `${k}='${v}' `).join('')}krnl-serve --db ${db} --key-hex ${key}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();

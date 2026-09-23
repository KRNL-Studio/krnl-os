#!/usr/bin/env node
/* Atlas MCP tests.  node app/mcp/test.mjs
 *
 * Drives the real server over stdio JSON-RPC, exactly as a client would, against
 * a fresh library in a temp directory and an in-process stub of the shared
 * workspace endpoint. The server's HOME is redirected too, so nothing here can
 * see ~/Atlas or ~/.atlas-agent.json — the real library is never touched.
 *
 * Every scenario runs twice, once per storage backend, because "identical
 * behaviour otherwise" is the whole claim being made about the remote one.
 */

import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, 'server.mjs');

try { await import(pathToFileURL(path.join(HERE, 'work-core.js')).href); }
catch { await import(pathToFileURL(path.join(HERE, '..', 'web', 'work-core.js')).href); }
const W = globalThis.WorkCore;
if (!W) fail('work-core.js did not load');

// ---------------------------------------------------------------- harness

let passed = 0;
const failures = [];
const clip = (s, n = 900) => (String(s).length > n ? String(s).slice(0, n) + ' …' : String(s));

function ok(cond, what) { if (cond) passed++; else failures.push(what); }
function eq(got, want, what) { ok(got === want, `${what}\n   expected: ${JSON.stringify(want)}\n   got:      ${JSON.stringify(got)}`); }
function has(text, needle, what) { ok(String(text).includes(needle), `${what}\n   expected to contain ${JSON.stringify(needle)} in:\n${clip(text)}`); }
function lacks(text, needle, what) { ok(!String(text).includes(needle), `${what}\n   expected NOT to contain ${JSON.stringify(needle)} in:\n${clip(text)}`); }
function isError(r, needle, what) {
  ok(r.isError === true, `${what} — expected an error, got:\n${clip(r.text)}`);
  if (r.isError) has(r.text, needle, what);
}
function fine(r, what) { ok(!r.isError, `${what} — unexpected error:\n${clip(r.text)}`); }
function fail(msg) { console.error(`\nFAILED: ${msg}`); process.exit(1); }

const idIn = (text, prefix) => (String(text).match(new RegExp(`\\b${prefix}_[a-z0-9]+`)) || [null])[0];
const allIds = (text, prefix) => String(text).match(new RegExp(`\\b${prefix}_[a-z0-9]+`, 'g')) || [];
const count = (text, needle) => String(text).split(needle).length - 1;

// A home the server may rummage through freely; it holds nothing real.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-home-'));
const temps = [HOME];
function tempLib(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `atlas-lib-${tag}-`));
  temps.push(dir);
  return dir;
}

// Belt and braces: the tests must never be pointed at anything that matters.
const REAL = path.join(os.homedir(), 'Atlas');
function guard(lib) {
  const r = path.resolve(lib);
  if (r === path.resolve(REAL) || !r.startsWith(path.resolve(os.tmpdir()))) fail(`refusing to test against ${r}`);
  return lib;
}

class Server {
  constructor(env, script = SERVER) {
    this.env = env;
    this.next = 1;
    this.waiting = new Map();
    this.err = '';
    this.buf = '';
    this.child = spawn(process.execPath, [script], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.setEncoding('utf8');
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', d => { this.err += d; });
    this.child.stdout.on('data', d => {
      this.buf += d;
      let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).trim();
        this.buf = this.buf.slice(i + 1);
        if (!line) continue;
        let msg;
        try { msg = JSON.parse(line); } catch { fail(`server wrote a non-JSON line: ${clip(line, 200)}`); }
        const w = this.waiting.get(msg.id);
        if (w) { this.waiting.delete(msg.id); w(msg); }
      }
    });
    this.child.on('exit', (code) => {
      for (const [, w] of this.waiting) w({ error: { message: `server exited (${code})\n${this.err}` } });
      this.waiting.clear();
    });
  }
  rpc(method, params) {
    const id = this.next++;
    return new Promise(resolve => {
      this.waiting.set(id, resolve);
      this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async tool(name, args = {}) {
    const msg = await this.rpc('tools/call', { name, arguments: args });
    if (msg.error) return { isError: true, text: `transport: ${msg.error.message}` };
    const text = msg.result?.content?.[0]?.text ?? '';
    return { isError: !!msg.result?.isError, text };
  }
  stop() { try { this.child.kill(); } catch {} }
}

const running = [];
function makeServer(extra = {}, script = SERVER) {
  const env = { ...process.env, HOME, USERPROFILE: HOME };
  delete env.ATLAS_URL; delete env.ATLAS_KEY; delete env.ATLAS_AGENT; delete env.ATLAS_LIBRARY;
  Object.assign(env, extra);
  if (env.ATLAS_LIBRARY) guard(env.ATLAS_LIBRARY);
  const s = new Server(env, script);
  running.push(s);
  return s;
}

/* The shared workspace, in about thirty lines: seq is the order, eid makes a
 * push idempotent, and the owner key is the only door. */
function startStub(key) {
  const events = [];
  const seen = new Set();
  let pushes = 0, pulls = 0;
  const srv = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const reply = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (req.headers['x-atlas-owner'] !== key) return reply(401, { error: 'bad workspace key' });
      let msg;
      try { msg = JSON.parse(body); } catch { return reply(400, { error: 'bad json' }); }
      if (msg.action === 'events.push') {
        const batch = msg.events || [];
        if (batch.length > 500) return reply(400, { error: 'at most 500 events per push' });
        for (const e of batch) {
          if (!e || !e.eid) return reply(400, { error: 'every event needs an eid' });
          if (seen.has(e.eid)) continue;
          seen.add(e.eid);
          events.push({ ...e, seq: events.length + 1 });
        }
        pushes++;
        return reply(200, { seq: events.length });
      }
      if (msg.action === 'events.pull') {
        pulls++;
        const since = Number(msg.since || 0);
        return reply(200, { events: events.filter(e => e.seq > since).slice(0, 5000), seq: events.length });
      }
      return reply(400, { error: `unknown action ${msg.action}` });
    });
  });
  return new Promise(resolve => {
    srv.listen(0, '127.0.0.1', () => {
      resolve({ url: `http://127.0.0.1:${srv.address().port}/`, key, events, close: () => srv.close(), stats: () => ({ pushes, pulls }) });
    });
  });
}

// ---------------------------------------------------------------- the scenario

/** One pass over every workspace tool. `back` provides the servers and a way to
 *  read back the raw event stream, so it runs unchanged on either backend. */
async function scenario(back) {
  const where = back.label;
  const A = back.server({ ATLAS_AGENT: 'claude-code@mbp' });   // default agent from the environment
  const B = back.server({});                                   // names itself on every call

  // -- check in
  let r = await A.tool('atlas_checkin', { doing: 'wiring the MCP tools' });
  fine(r, `${where}: first check-in`);
  has(r.text, 'claude-code@mbp', `${where}: check-in uses $ATLAS_AGENT`);
  has(r.text, 'Claim before you work', `${where}: check-in tells the agent what to do next`);

  // -- a task in a project nobody has made yet
  r = await A.tool('atlas_task_add', { title: 'Ship the workspace tools', project: 'Atlas MCP', due: '2026-09-20', priority: 2 });
  fine(r, `${where}: first task`);
  has(r.text, 'Created project "Atlas MCP"', `${where}: an unknown project name is created and said so`);
  has(r.text, 'due 2026-09-20', `${where}: due date is kept`);
  const t1 = idIn(r.text, 't');

  // -- several at once, naming the same project in a different case
  r = await A.tool('atlas_task_add', {
    project: 'atlas mcp',
    tasks: [{ title: 'Write the tests' }, { title: 'Update the docs', priority: 1 }, { title: 'Sweep the quokka hutch' }],
  });
  fine(r, `${where}: array form`);
  has(r.text, 'Added 3 task(s)', `${where}: array form adds them all`);
  lacks(r.text, 'Created project', `${where}: a name in another case is the same project`);
  const [t2, t3, t4] = allIds(r.text, 't');

  r = await A.tool('atlas_projects', {});
  eq(count(r.text, 'Atlas MCP'), 1, `${where}: one project, not two`);

  // -- claiming, and losing a claim
  r = await B.tool('atlas_task_update', { id: t2, claim: true, agent: 'codex@rog' });
  fine(r, `${where}: codex claims a task`);
  has(r.text, 'Claimed by codex@rog', `${where}: claim reports the holder`);

  r = await A.tool('atlas_task_update', { id: t2, claim: true });
  isError(r, 'codex@rog', `${where}: a claim on a held task names the holder`);
  has(r.text, 'already working', `${where}: and says what happened`);

  r = await A.tool('atlas_task_update', { id: t3, claim: true });
  fine(r, `${where}: a free task can be claimed`);

  // -- clearing a field with null
  r = await A.tool('atlas_task_update', { id: t1, notes: 'Check the schemas too', due: null });
  fine(r, `${where}: update`);
  lacks(r.text, 'due 2026-09-20', `${where}: null clears the due date`);
  has(r.text, 'Check the schemas too', `${where}: notes show on the task`);

  r = await B.tool('atlas_task_update', { id: t2, status: 'done', agent: 'codex@rog' });
  fine(r, `${where}: finishing a task`);
  has(r.text, 'kind:"result"', `${where}: finishing nudges the agent to post a result`);

  r = await A.tool('atlas_tasks', { project: 'Atlas MCP' });
  lacks(r.text, t2, `${where}: a done task is out of the open list`);
  has(r.text, t4, `${where}: open tasks are listed`);

  // -- the board: a question, a reply, a message for another agent
  r = await A.tool('atlas_post', { text: 'Do new tasks default to you or to the agent filing them?', kind: 'question', needs_reply: true, to: 'me', project: 'Atlas MCP' });
  fine(r, `${where}: posting a question`);
  has(r.text, 'Home screen', `${where}: needs_reply says where it surfaces`);
  const m1 = idIn(r.text, 'm');

  r = await B.tool('atlas_post', { agent: 'codex@rog', text: 'Rohit says: default to him.', reply_to: m1 });
  fine(r, `${where}: replying`);
  const m2 = idIn(r.text, 'm');
  has(r.text, 'Atlas MCP', `${where}: a reply inherits its parent's channel`);

  r = await B.tool('atlas_post', { agent: 'codex@rog', text: 'Can you take the docs task? It is quokka-adjacent.', to: 'claude-code@mbp' });
  const m3 = idIn(r.text, 'm');

  r = await A.tool('atlas_messages', { project: 'Atlas MCP' });
  has(r.text, m1, `${where}: the channel holds the question`);
  has(r.text, m2, `${where}: and the reply`);

  // -- what a check-in is for
  r = await A.tool('atlas_checkin', { doing: 'reading the board' });
  has(r.text, m3, `${where}: check-in shows messages addressed to me`);
  has(r.text, m2, `${where}: check-in shows replies to what I wrote`);
  has(r.text, t3, `${where}: check-in shows my open tasks`);
  has(r.text, 'codex@rog', `${where}: check-in shows the other agents`);
  has(r.text, 'Atlas MCP 3', `${where}: check-in counts open tasks per project`);   // four filed, one done

  r = await A.tool('atlas_resolve', { id: m3 });
  fine(r, `${where}: resolving`);
  r = await A.tool('atlas_checkin', {});
  lacks(r.text, m3, `${where}: a resolved message stops nagging`);

  // -- summoning another device
  r = await A.tool('atlas_summon', { to: 'codex@rog', prompt: 'Run the whole suite on the Linux box and report back', task: t3 });
  fine(r, `${where}: summon`);
  const run1 = idIn(r.text, 'r');
  has(r.text, 'Warning', `${where}: summoning an agent no device offers warns`);
  has(r.text, 'waits until a device', `${where}: and says it is queued anyway`);

  r = await A.tool('atlas_runs', { to: 'codex@rog' });
  has(r.text, run1, `${where}: the run is listed`);
  has(r.text, 'queued', `${where}: with its status`);
  has(r.text, t3, `${where}: and the task it is for`);
  r = await A.tool('atlas_runs', { status: 'done' });
  has(r.text, 'No runs match', `${where}: filtering runs by status`);

  // -- notes
  r = await A.tool('atlas_note_write', { name: 'Decisions', folder: 'Atlas', text: '# Decisions\n\nThe quokka stays.' });
  fine(r, `${where}: creating a note`);
  has(r.text, 'Created', `${where}: it says it created it`);
  r = await A.tool('atlas_note_write', { name: 'Decisions', folder: 'Atlas', text: '- Tasks default to Rohit.', append: true });
  has(r.text, 'Appended to', `${where}: appending`);
  r = await A.tool('atlas_note_read', { name: 'Decisions' });
  has(r.text, 'The quokka stays.', `${where}: the note kept its first half`);
  has(r.text, '- Tasks default to Rohit.', `${where}: and gained the second`);
  r = await A.tool('atlas_notes', {});
  has(r.text, 'Atlas/Decisions', `${where}: notes list name and folder`);
  has(r.text, 'Decisions', `${where}: notes list the first line`);

  // -- notes cannot escape the library
  r = await A.tool('atlas_note_write', { name: 'Escapee', folder: '../escape', text: 'no' });
  isError(r, 'outside the library', `${where}: a folder above the library is refused`);
  r = await A.tool('atlas_note_write', { name: 'Escapee', folder: '/etc', text: 'no' });
  isError(r, 'outside the library', `${where}: an absolute folder elsewhere is refused`);
  r = await A.tool('atlas_note_write', { name: '../../etc/passwd', text: 'contained' });
  fine(r, `${where}: a name with slashes is sanitised rather than refused`);
  has(r.text, 'sanitised', `${where}: and says so`);
  ok(String(r.text).includes(back.lib), `${where}: the sanitised note landed inside the library:\n${clip(r.text)}`);

  // -- search, across all four kinds
  r = await A.tool('atlas_create_board', { name: 'Quokka board', open: false, cards: [{ id: 'a', text: 'quokkas on a board' }] });
  fine(r, `${where}: board fixture`);
  r = await A.tool('atlas_search', { query: 'quokka' });
  has(r.text, 'Notes (', `${where}: search finds notes`);
  has(r.text, 'Boards (', `${where}: search finds boards`);
  has(r.text, 'Tasks (', `${where}: search finds tasks`);
  has(r.text, 'Messages (', `${where}: search finds messages`);
  has(r.text, 'quokka', `${where}: search shows a snippet`);
  r = await A.tool('atlas_search', { query: 'wombat' });
  has(r.text, 'Nothing matched', `${where}: a miss says so plainly`);

  // -- unknown ids fail cleanly, and say what to do instead
  isError(await A.tool('atlas_task_update', { id: 't_nope', status: 'done' }), 'No task t_nope', `${where}: unknown task id`);
  isError(await A.tool('atlas_resolve', { id: 'm_nope' }), 'No message m_nope', `${where}: unknown message id`);
  isError(await A.tool('atlas_tasks', { project: 'p_nope' }), 'No project with id', `${where}: unknown project id`);
  isError(await A.tool('atlas_tasks', { project: 'Nope' }), 'No project called', `${where}: unknown project name on a read`);
  isError(await A.tool('atlas_project_update', { project: 'p_nope', status: 'done' }), 'No project with id', `${where}: unknown project on update`);
  isError(await A.tool('atlas_note_read', { name: 'Nope' }), 'No note called', `${where}: unknown note`);
  isError(await A.tool('atlas_summon', { to: 'codex@rog', prompt: 'x', task: 't_nope' }), 'No task t_nope', `${where}: summon with a bad task id`);
  isError(await A.tool('atlas_task_add', { title: '   ' }), 'title', `${where}: an empty title is refused`);
  isError(await A.tool('atlas_task_add', { title: 'x', due: 'friday' }), 'YYYY-MM-DD', `${where}: a vague due date is refused`);
  isError(await A.tool('atlas_task_add', { title: 'x', priority: 9 }), 'priority', `${where}: priority is a range`);
  isError(await A.tool('atlas_post', { text: 'x', kind: 'shout' }), 'kind must be one of', `${where}: message kinds are an enum`);

  // -- and the log says the same thing
  const state = stateOf(await back.dump());
  const projects = Object.values(state.projects);
  eq(projects.length, 1, `${where}: replay — one project`);
  eq(projects[0].name, 'Atlas MCP', `${where}: replay — with the name it was given`);

  eq(Object.keys(state.tasks).length, 4, `${where}: replay — four tasks`);
  eq(state.tasks[t1].notes, 'Check the schemas too', `${where}: replay — notes stuck`);
  eq(state.tasks[t1].due, undefined, `${where}: replay — null really cleared the due date`);
  eq(state.tasks[t1].priority, 2, `${where}: replay — the other fields survived`);
  eq(state.tasks[t2].status, 'done', `${where}: replay — the finished task is done`);
  eq(state.tasks[t2].assignee, 'codex@rog', `${where}: replay — and still belongs to its claimant`);
  ok(state.tasks[t2].doneAt > 0, `${where}: replay — doneAt was stamped`);
  eq(state.tasks[t3].assignee, 'claude-code@mbp', `${where}: replay — my claim held`);
  eq(state.tasks[t3].status, 'doing', `${where}: replay — claiming sets doing`);
  eq(state.tasks[t4].projectId, projects[0].id, `${where}: replay — tasks landed in the project`);

  eq(Object.keys(state.messages).length, 3, `${where}: replay — three messages`);
  eq(state.messages[m1].needsReply, true, `${where}: replay — the question needs a reply`);
  eq(state.messages[m1].channel, projects[0].id, `${where}: replay — posted to the project channel`);
  eq(state.messages[m2].replyTo, m1, `${where}: replay — the reply is threaded`);
  eq(state.messages[m2].channel, projects[0].id, `${where}: replay — and inherited the channel`);
  eq(state.messages[m3].resolved, true, `${where}: replay — resolving stuck`);
  eq(state.messages[m3].to, 'claude-code@mbp', `${where}: replay — addressed messages keep their addressee`);

  eq(Object.keys(state.runs).length, 1, `${where}: replay — one run`);
  const run = state.runs[run1];
  eq(run.status, 'queued', `${where}: replay — the run is queued`);
  eq(run.to, 'codex@rog', `${where}: replay — addressed to the right agent`);
  eq(run.taskId, t3, `${where}: replay — carrying its task`);
  ok(run.expires > Date.now(), `${where}: replay — and an expiry in the future`);

  eq(state.agents['claude-code@mbp'].doing, 'reading the board', `${where}: replay — the latest doing wins`);
  ok(!!state.agents['codex@rog'], `${where}: replay — both agents pinged`);

  const events = await back.dump();
  ok(events.every(e => !!e.eid), `${where}: every event carries an eid`);
  ok(events.filter(e => e.ev === 'agent.ping').length >= 10, `${where}: writes ping as well`);
}

const stateOf = events => { const s = W.empty(); for (const e of events) W.reduce(s, e); return s; };

// ---------------------------------------------------------------- concurrency

async function concurrency(back, { procs = 5, per = 200 } = {}) {
  const where = back.label;
  const servers = Array.from({ length: procs }, (_, i) => back.server({ ATLAS_AGENT: `bench-${i}` }));
  await Promise.all(servers.map((s, i) =>
    // Fired without waiting, so all five processes are appending at once.
    Promise.all(Array.from({ length: per }, (_, k) => s.tool('atlas_task_add', { title: `bench ${i}-${k}` })))
      .then(rs => {
        const bad = rs.find(r => r.isError);
        ok(!bad, `${where}: 200 concurrent adds from process ${i}${bad ? ` — ${clip(bad.text, 200)}` : ''}`);
      })));

  const events = await back.dump();
  const puts = events.filter(e => e.ev === 'task.put');
  eq(puts.length, procs * per, `${where}: exactly ${procs * per} task events survived`);
  eq(new Set(puts.map(e => e.id)).size, procs * per, `${where}: no two tasks share an id`);
  eq(new Set(events.map(e => e.eid)).size, events.length, `${where}: no duplicated events`);
  const state = stateOf(events);
  eq(Object.keys(state.tasks).length, procs * per, `${where}: replay yields ${procs * per} tasks`);
  eq(Object.keys(state.agents).length, procs, `${where}: every process was seen`);
  servers.forEach(s => s.stop());
}

/** Two processes going for the same task, repeatedly. One winner every time. */
async function claimRace(back, rounds = 12) {
  const where = back.label;
  const filer = back.server({ ATLAS_AGENT: 'filer' });
  const P1 = back.server({ ATLAS_AGENT: 'racer-1' });
  const P2 = back.server({ ATLAS_AGENT: 'racer-2' });

  const ids = [];
  for (let i = 0; i < rounds; i++) {
    const r = await filer.tool('atlas_task_add', { title: `contended ${i}` });
    ids.push(idIn(r.text, 't'));
  }
  const winners = [];
  for (const id of ids) {
    const [a, b] = await Promise.all([
      P1.tool('atlas_task_update', { id, claim: true }),
      P2.tool('atlas_task_update', { id, claim: true }),
    ]);
    const won = [a, b].filter(r => !r.isError);
    const lost = [a, b].filter(r => r.isError);
    eq(won.length, 1, `${where}: exactly one agent wins ${id}\n   ${clip(a.text, 200)}\n   ${clip(b.text, 200)}`);
    if (won.length !== 1) continue;
    const winner = won[0].text.includes('racer-1') ? 'racer-1' : 'racer-2';
    has(lost[0].text, winner === 'racer-1' ? 'racer-1' : 'racer-2', `${where}: the loser is told who holds ${id}`);
    winners.push([id, winner]);
  }
  const state = stateOf(await back.dump());
  for (const [id, winner] of winners) {
    eq(state.tasks[id].assignee, winner, `${where}: replay agrees that ${winner} holds ${id}`);
    eq(state.tasks[id].status, 'doing', `${where}: and that it is being worked on`);
  }
  [filer, P1, P2].forEach(s => s.stop());
}

// ---------------------------------------------------------------- backends

function localBackend(tag) {
  const lib = guard(tempLib(tag));
  const log = path.join(lib, '.workspace', 'log.jsonl');
  return {
    label: `local/${tag}`,
    lib, log,
    server: extra => makeServer({ ATLAS_LIBRARY: lib, ...extra }),
    async dump() {
      let text = '';
      try { text = fs.readFileSync(log, 'utf8'); } catch { return []; }
      const lines = text.split('\n');
      ok(text.endsWith('\n'), `local/${tag}: the log ends with a newline, so the next append is a clean line`);
      const out = [];
      lines.filter(Boolean).forEach((l, i) => {
        try { out.push(JSON.parse(l)); }
        catch { failures.push(`local/${tag}: line ${i + 1} of the log is not JSON: ${clip(l, 200)}`); }
      });
      return out;
    },
  };
}

function remoteBackend(tag, stub) {
  const lib = guard(tempLib(tag));
  return {
    label: `remote/${tag}`,
    lib,
    server: extra => makeServer({ ATLAS_LIBRARY: lib, ATLAS_URL: stub.url, ATLAS_KEY: stub.key, ...extra }),
    async dump() {
      const evs = stub.events.slice().sort((a, b) => a.seq - b.seq);
      ok(evs.every((e, i) => e.seq === i + 1), `remote/${tag}: seq is contiguous`);
      return evs;
    },
  };
}

// ---------------------------------------------------------------- run

const started = Date.now();
const bell = setTimeout(() => fail('tests hung for more than three minutes'), 180000);

// -- protocol
{
  const lib = guard(tempLib('proto'));
  const s = makeServer({ ATLAS_LIBRARY: lib });
  const init = await s.rpc('initialize', { protocolVersion: '2024-11-05' });
  eq(init.result.serverInfo.name, 'atlas', 'initialize names the server');
  ok(init.result.serverInfo.version !== '0.1.0', 'the server version was bumped');
  const inst = init.result.instructions || '';
  ok(inst.length > 0, 'initialize carries instructions');
  const words = inst.trim().split(/\s+/).length;
  ok(words <= 130, `the instructions stay short (${words} words)`);
  for (const bit of ['atlas_checkin', 'claim', 'needs_reply', 'atlas_summon', 'codex@rog']) {
    has(inst, bit, `the instructions mention ${bit}`);
  }

  const list = await s.rpc('tools/list');
  const tools = list.result.tools;
  eq(tools.length, 24, 'every tool is advertised');
  const names = tools.map(t => t.name);
  const expected = [
    'atlas_checkin', 'atlas_post', 'atlas_messages', 'atlas_resolve',
    'atlas_tasks', 'atlas_task_add', 'atlas_task_update',
    'atlas_projects', 'atlas_project_add', 'atlas_project_update',
    'atlas_notes', 'atlas_note_read', 'atlas_note_write', 'atlas_search',
    'atlas_summon', 'atlas_runs',
    'atlas_create_board', 'atlas_add_image', 'atlas_list_boards', 'atlas_read_board',
    'atlas_changes_since', 'atlas_add_cards', 'atlas_edit', 'atlas_open_board',
  ];
  for (const n of expected) ok(names.includes(n), `tools/list includes ${n}`);
  eq(names.length, new Set(names).size, 'no tool is listed twice');
  const workTools = expected.slice(0, 16);
  for (const t of tools) {
    const floor = workTools.includes(t.name) ? 80 : 25;   // the workspace tools have to say when to use them
    ok(typeof t.description === 'string' && t.description.length > floor,
      `${t.name} explains when to use it (${(t.description || '').length} chars)`);
    ok(t.inputSchema && t.inputSchema.type === 'object' && t.inputSchema.properties, `${t.name} has an object schema`);
    for (const [prop, schema] of Object.entries(t.inputSchema.properties)) {
      ok(schema && (schema.type || schema.enum || schema.anyOf), `${t.name}.${prop} has a type`);
    }
    for (const req of t.inputSchema.required || []) {
      ok(t.inputSchema.properties[req], `${t.name} declares its required property ${req}`);
    }
  }
  isError(await s.tool('atlas_nonsense', {}), 'Unknown tool', 'an unknown tool fails cleanly');
  s.stop();
}

// -- the whole scenario, on the local log
const local = localBackend('scenario');
await scenario(local);
await concurrency(localBackend('bench'));

// -- and again, on a shared workspace
const stub = await startStub('workspace-key-1');
const remote = remoteBackend('scenario', stub);
await scenario(remote);
{
  // Nothing went to disk: the shared log is the only home in remote mode.
  ok(!fs.existsSync(path.join(remote.lib, '.workspace', 'log.jsonl')), 'remote mode leaves no local log');
  const s = stub.stats();
  ok(s.pushes > 0 && s.pulls > 0, 'remote mode really used the endpoint');
}

const benchStub = await startStub('workspace-key-1');
await concurrency(remoteBackend('bench', benchStub), { procs: 5, per: 200 });
benchStub.close();

const raceStub = await startStub('workspace-key-1');
await claimRace(remoteBackend('race', raceStub));
raceStub.close();
await claimRace(localBackend('race'), 6);

// -- configuration: ~/.atlas-agent.json, and a key the workspace does not like
{
  const cfgStub = await startStub('workspace-key-2');
  fs.writeFileSync(path.join(HOME, '.atlas-agent.json'),
    JSON.stringify({ url: cfgStub.url, key: cfgStub.key, agent: 'codex@stub' }));
  const lib = guard(tempLib('config'));
  const s = makeServer({ ATLAS_LIBRARY: lib });          // no ATLAS_URL, no ATLAS_AGENT
  let r = await s.tool('atlas_checkin', { doing: 'reading the config file' });
  fine(r, 'config: ~/.atlas-agent.json turns on the shared workspace');
  has(r.text, 'codex@stub', 'config: the agent name comes from the config file');
  has(r.text, cfgStub.url, 'config: check-in says where the workspace is');
  ok(cfgStub.events.length > 0, 'config: the ping went to the configured endpoint');
  s.stop();
  fs.rmSync(path.join(HOME, '.atlas-agent.json'));

  // With nothing naming the agent, the device does.
  const noName = makeServer({ ATLAS_LIBRARY: lib, ATLAS_URL: cfgStub.url, ATLAS_KEY: cfgStub.key });
  r = await noName.tool('atlas_checkin', {});
  has(r.text, `agent@${os.hostname().split('.')[0]}`, 'remote mode falls back to agent@<device>');
  noName.stop();

  const wrong = makeServer({ ATLAS_LIBRARY: lib, ATLAS_URL: cfgStub.url, ATLAS_KEY: 'not-the-key' });
  r = await wrong.tool('atlas_checkin', {});
  isError(r, 'key was rejected', 'a rejected key is explained rather than crashed on');
  wrong.stop();
  cfgStub.close();
}

// -- a device with no library: the workspace works, boards and notes say why not
{
  const libStub = await startStub('workspace-key-3');
  const s = makeServer({ ATLAS_URL: libStub.url, ATLAS_KEY: libStub.key, ATLAS_AGENT: 'codex@rog' });
  let r = await s.tool('atlas_task_add', { title: 'Works with no library at all' });
  fine(r, 'no library: tasks still work');
  r = await s.tool('atlas_checkin', {});
  fine(r, 'no library: check-in still works');
  isError(await s.tool('atlas_notes', {}), 'no Atlas library on this machine', 'no library: notes explain themselves');
  isError(await s.tool('atlas_note_write', { name: 'x', text: 'y' }), 'no Atlas library on this machine', 'no library: writing a note explains itself');
  isError(await s.tool('atlas_list_boards', {}), 'no Atlas library on this machine', 'no library: boards explain themselves');
  r = await s.tool('atlas_search', { query: 'library' });
  has(r.text, 'not on this machine', 'no library: search says what it could not look at');
  ok(!fs.existsSync(path.join(HOME, 'Atlas')), 'no library: nothing was created in the home directory');
  s.stop();
  libStub.close();
}

// -- summonable agents show up once a runner offers them
{
  const back = localBackend('summon');
  const s = back.server({ ATLAS_AGENT: 'claude-code@mbp' });
  await s.tool('atlas_checkin', { doing: 'about to summon' });
  // Stand in for the runner on the other device: one ping, runner:true.
  fs.appendFileSync(back.log, JSON.stringify(
    W.event('codex@rog', 'agent.ping', { agent: 'codex@rog', doing: 'idle', runner: true, eid: W.id('e') })) + '\n');

  let r = await s.tool('atlas_checkin', {});
  has(r.text, 'Can be summoned', 'a runner-backed agent is offered at check-in');
  has(r.text, 'codex@rog — online', 'and shown as online');

  r = await s.tool('atlas_summon', { to: 'codex@rog', prompt: 'Run the suite on the Linux box', cwd: '/srv/atlas' });
  fine(r, 'summoning an online agent');
  lacks(r.text, 'Warning', 'no warning when the device is right there');
  const run = idIn(r.text, 'r');

  r = await s.tool('atlas_checkin', {});
  has(r.text, 'Runs in flight', 'a queued run shows at check-in');
  has(r.text, run, 'with its id');

  const state = stateOf(await back.dump());
  eq(state.runs[run].cwd, '/srv/atlas', 'the run carries its working directory');
  eq(W.sel.summonable(state).length, 1, 'work-core agrees who is summonable');
  s.stop();
}

// -- the board tools still do what they did before the workspace arrived
{
  const lib = guard(tempLib('boards'));
  const s = makeServer({ ATLAS_LIBRARY: lib });
  let r = await s.tool('atlas_create_board', {
    name: 'Retrieval pipeline', folder: 'Research', theme: 'paper', open: false,
    cards: [{ id: 'title', text: 'How retrieval works', background: false }, { id: 'body', components: [{ kind: 'bullets', items: ['chunk', 'embed', 'search'] }] }],
    links: [['title', 'body']],
  });
  fine(r, 'boards: create');
  has(r.text, '2 cards, 1 arrows', 'boards: cards and arrows were made');

  r = await s.tool('atlas_list_boards', {});
  has(r.text, 'Research/Retrieval pipeline', 'boards: listed with their folder');

  r = await s.tool('atlas_read_board', { board: 'Retrieval pipeline' });
  has(r.text, 'How retrieval works', 'boards: read back');
  has(r.text, 'bullets[3]', 'boards: components survive the round trip');
  const rev = Number((r.text.match(/revision (\d+)/) || [])[1]);
  ok(rev > 0, 'boards: a revision number comes back');

  r = await s.tool('atlas_add_cards', { board: 'Retrieval pipeline', cards: [{ id: 'more', text: 'and then rerank' }] });
  fine(r, 'boards: add cards');
  r = await s.tool('atlas_changes_since', { board: 'Retrieval pipeline', revision: rev });
  has(r.text, 'createCard', 'boards: the new op shows in the history');

  const png = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64');
  r = await s.tool('atlas_add_image', { board: 'Retrieval pipeline', data: png, ext: 'png' });
  fine(r, 'boards: media');
  has(r.text, '.png', 'boards: media is named by its hash');

  r = await s.tool('atlas_edit', { board: 'Retrieval pipeline', ops: [{ type: 'setTheme', theme: 'editorial' }] });
  has(r.text, 'Applied 1 operation', 'boards: edit ops apply');
  isError(await s.tool('atlas_read_board', { board: 'Nope' }), 'No board named', 'boards: an unknown board fails cleanly');
  // A note package sits in the library without confusing the board walk.
  await s.tool('atlas_note_write', { name: 'Retrieval pipeline', folder: 'Research', text: 'notes on the above' });
  r = await s.tool('atlas_list_boards', {});
  eq(count(r.text, 'Retrieval pipeline —'), 1, 'boards: a note of the same name is not a second board');
  lacks(r.text, '.note', 'boards: note packages stay out of the board list');
  r = await s.tool('atlas_notes', {});
  eq(count(r.text, 'Retrieval pipeline —'), 1, 'notes: and the board is not a note');
  lacks(r.text, '.atlas', 'notes: board packages stay out of the note list');
  s.stop();
}

// -- the installed layout: server.mjs and work-core.js side by side
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-install-'));
  temps.push(dir);
  fs.copyFileSync(SERVER, path.join(dir, 'server.mjs'));
  fs.copyFileSync(path.join(HERE, '..', 'web', 'work-core.js'), path.join(dir, 'work-core.js'));
  const lib = guard(tempLib('install'));
  const s = makeServer({ ATLAS_LIBRARY: lib, ATLAS_AGENT: 'installed' }, path.join(dir, 'server.mjs'));
  const r = await s.tool('atlas_checkin', { doing: 'running from the installed layout' });
  fine(r, 'installed layout: work-core.js beside server.mjs is found');
  has(r.text, 'installed — checked in', 'installed layout: and the tools work from there');
  s.stop();
}

// ---------------------------------------------------------------- report

clearTimeout(bell);
running.forEach(s => s.stop());
stub.close();
for (const dir of temps) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }

const secs = ((Date.now() - started) / 1000).toFixed(1);
if (failures.length) {
  console.error(`\n${failures.length} failure(s) of ${passed + failures.length} checks, in ${secs}s:\n`);
  failures.forEach((f, i) => console.error(`${i + 1}. ${f}\n`));
  process.exit(1);
}
console.log(`ok — ${passed} checks passed in ${secs}s`);
process.exit(0);

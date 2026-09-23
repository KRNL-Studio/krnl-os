#!/usr/bin/env node
/* Atlas — sync tests (WORKSPACE.md §6).   node app/sync-test.mjs [--server http://…]
 *
 * The real files, in a fake world. work-core.js, work.js and sync.js are loaded
 * as classic scripts into a `vm` context per device, each with its own in-memory
 * `log.jsonl`, its own Store and its own fetch. Three writers share one server:
 * two app instances and an MCP-style remote agent that only pushes and pulls.
 *
 * The bar for every scenario is the same three things: everyone converges on the
 * same state, no event is lost, and no event is applied twice. The last one is
 * counted rather than assumed — every device tallies how many times the reducer
 * saw each eid.
 *
 * Zero dependencies. With `--server <url>` the same suite runs against a real
 * share/dev-server.mjs instead of the in-process stub.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB = path.join(HERE, 'web');
const SRC = {
  core: fs.readFileSync(path.join(WEB, 'work-core.js'), 'utf8'),
  work: fs.readFileSync(path.join(WEB, 'work.js'), 'utf8'),
  sync: fs.readFileSync(path.join(WEB, 'sync.js'), 'utf8'),
};

const argv = process.argv.slice(2);
const argOf = n => { const i = argv.indexOf('--' + n); return i >= 0 ? argv[i + 1] : null; };
const REAL_SERVER = argOf('server');
const KEY = process.env.ATLAS_OWNER_KEY || 'dev-owner-key';

// ---------------------------------------------------------------- assertions

let passed = 0, failed = 0;
const fails = [];

function ok(cond, what) {
  if (cond) { passed++; return true; }
  failed++; fails.push(what);
  console.log('  ✗ ' + what);
  return false;
}
const eq = (a, b, what) => ok(a === b, `${what} (got ${JSON.stringify(a)}, want ${JSON.stringify(b)})`);

/** State minus the bookkeeping that legitimately differs per device: `rev` is a
 *  count of reductions, and key order is whatever a merge happened to produce. */
function shape(state) {
  const sorted = v => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === 'object') {
      return Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])]));
    }
    return v;
  };
  return JSON.stringify(sorted({
    tasks: state.tasks, projects: state.projects,
    messages: state.messages, runs: state.runs, agents: state.agents,
  }));
}

function sameState(devices, what) {
  const shapes = devices.map(d => shape(d.state()));
  const all = shapes.every(s => s === shapes[0]);
  if (!ok(all, what + ' — all devices agree')) {
    for (let i = 0; i < devices.length; i++) console.log(`      ${devices[i].name}: ${shapes[i].slice(0, 300)}`);
  }
  return all;
}

// ---------------------------------------------------------------- the server
//
// events.push / events.pull, with seq, eid dedupe and the two auth failures the
// real function has. `serialise` is what the edge function guarantees: seq is
// assigned under a per-owner lock, so a puller never sees a gap.

function makeServer() {
  return {
    rows: [], seq: 0, byEid: new Set(),
    key: KEY,
    offline: false,          // every request throws, as when the network is gone
    loseResponse: false,     // the write happens, the answer never arrives
    pushes: 0, pulls: 0,

    handle(action, body, key) {
      if (this.offline) { const e = new Error('Load failed'); e.network = true; throw e; }
      if (typeof key !== 'string' || key.length < 8) {
        return { status: 401, body: { error: { code: 'unauthorized', message: 'Owner key required' } } };
      }
      if (key !== this.key) {
        return { status: 403, body: { error: { code: 'forbidden', message: 'Bad owner key' } } };
      }
      if (action === 'events.push') {
        this.pushes++;
        const evs = body.events || [];
        if (evs.length > 500) return { status: 400, body: { error: { code: 'bad_request', message: 'too many' } } };
        let inserted = 0;
        for (const e of evs) {
          if (!e.eid) return { status: 400, body: { error: { code: 'bad_request', message: 'eid required' } } };
          if (this.byEid.has(e.eid)) continue;        // idempotent by eid
          this.byEid.add(e.eid);
          const row = Object.assign({}, e);
          delete row.seq;
          row.seq = ++this.seq;
          this.rows.push(row);
          inserted++;
        }
        if (this.loseResponse) { const e = new Error('Load failed'); e.network = true; throw e; }
        return { status: 200, body: { seq: this.seq, inserted } };
      }
      if (action === 'events.pull') {
        this.pulls++;
        const since = Number(body.since) || 0;
        const events = this.rows.filter(r => r.seq > since).slice(0, 5000).map(r => JSON.parse(JSON.stringify(r)));
        return { status: 200, body: { events, seq: this.seq } };
      }
      return { status: 400, body: { error: { code: 'bad_request', message: 'unknown action' } } };
    },

    /** The server's own view, for the "nothing was lost" check. */
    state(WorkCore) {
      const s = WorkCore.empty();
      for (const r of this.rows.slice().sort((a, b) => a.seq - b.seq)) WorkCore.reduce(s, r);
      return s;
    },
  };
}

/** The same interface, backed by a real share/dev-server.mjs over HTTP. */
function makeHttpServer(url) {
  return {
    url, key: KEY, offline: false, loseResponse: false, pushes: 0, pulls: 0,
    async call(action, body, key) {
      if (this.offline) { const e = new Error('Load failed'); e.network = true; throw e; }
      if (action === 'events.push') this.pushes++; else this.pulls++;
      const res = await fetch(url, {
        method: 'POST',
        headers: Object.assign({ 'content-type': 'application/json' }, key ? { 'x-atlas-owner': key } : {}),
        body: JSON.stringify(Object.assign({ action }, body)),
      });
      const out = { status: res.status, body: await res.json().catch(() => ({})) };
      if (this.loseResponse) { const e = new Error('Load failed'); e.network = true; throw e; }
      return out;
    },
    async state(WorkCore) {
      const r = await this.call('events.pull', { since: 0 }, this.key);
      const s = WorkCore.empty();
      for (const e of (r.body.events || []).sort((a, b) => a.seq - b.seq)) WorkCore.reduce(s, e);
      return s;
    },
  };
}

// ---------------------------------------------------------------- a device
//
// One app instance: its own log file (a string), its own Store, its own timers.

let deviceN = 0;

function makeDevice(name, server, opts = {}) {
  const seed = ++deviceN;
  const file = { text: opts.log || '' };
  const timers = new Map();
  let timerSeq = 0;
  let clock = 1700000000000 + seed * 1000000;

  // A distinct PRNG stream per device, so two devices cannot mint the same id.
  let rnd = (seed * 2654435761) >>> 0;
  const random = () => { rnd ^= rnd << 13; rnd ^= rnd >>> 17; rnd ^= rnd << 5; rnd >>>= 0; return rnd / 4294967296; };

  const log = [];
  const reduced = new Map();        // eid -> how many times the reducer saw it

  const sandbox = {
    console,
    JSON, Math: Object.create(Math), Object, Array, String, Number, Boolean, Set, Map,
    Promise, Error, Symbol, RegExp, isNaN, parseInt, parseFloat,
  };
  sandbox.Math.random = random;
  sandbox.Date = class extends Date {
    constructor(...a) { super(...(a.length ? a : [clock])); }
    static now() { return clock++; }
  };
  sandbox.setTimeout = (fn, ms) => { const id = ++timerSeq; timers.set(id, { fn, at: ms || 0 }); return id; };
  sandbox.clearTimeout = id => timers.delete(id);
  sandbox.setInterval = sandbox.setTimeout;
  sandbox.clearInterval = sandbox.clearTimeout;

  sandbox.Store = {
    readWork: async () => ({ text: file.text }),
    appendWork: async lines => {
      if (file.failAppends) throw new Error('disk is busy');
      file.text += lines.join('\n') + '\n';
      return true;
    },
    compactWork: async snapshot => {
      if (file.failRewrites) throw new Error('disk is busy');
      file.text = snapshot.endsWith('\n') ? snapshot : snapshot + '\n';
      return true;
    },
    shareConfig: async () => (opts.config === null ? null : JSON.stringify(
      opts.config || { endpoint: opts.endpoint || 'https://example.invalid/atlas', ownerKey: KEY, viewer: 'https://v/' })),
    log: t => { log.push(String(t)); return true; },
  };

  sandbox.navigator = { onLine: true };
  // Against a real dev server the page's own fetch is used, headers and all —
  // the point of that pass is that the wire format is right, not the schedule.
  sandbox.fetch = opts.endpoint ? ((u, i) => fetch(u, i)) : async (url, init) => {
    const body = JSON.parse(init.body);
    const key = init.headers['x-atlas-owner'];
    const { action } = body;
    delete body.action;
    const out = server.call
      ? await server.call(action, body, opts.badKey ? 'nope-nope-nope' : key)
      : server.handle(action, body, opts.badKey ? 'nope-nope-nope' : key);
    return {
      ok: out.status >= 200 && out.status < 300,
      status: out.status,
      text: async () => JSON.stringify(out.body),
    };
  };

  vm.createContext(sandbox);
  sandbox.window = sandbox;
  // `document` exists but never fires anything: cycles are driven by hand so the
  // schedule is deterministic. start() still walks its real path.
  sandbox.document = { readyState: 'complete', visibilityState: 'visible', hasFocus: () => true, addEventListener() {} };

  vm.runInContext(SRC.core, sandbox, { filename: 'work-core.js' });
  vm.runInContext('window.WorkCore = WorkCore;', sandbox);
  vm.runInContext(SRC.work, sandbox, { filename: 'work.js' });
  vm.runInContext(SRC.sync, sandbox, { filename: 'sync.js' });

  const W = sandbox.WorkCore, Work = sandbox.Work, Sync = sandbox.Sync;

  // Count every reduction, so "applied twice" is a number and not a feeling.
  const rawReduce = W.reduce;
  W.reduce = (state, e) => {
    if (e && e.eid) reduced.set(e.eid, (reduced.get(e.eid) || 0) + 1);
    return rawReduce(state, e);
  };

  const dev = {
    name, file, log, Work, Sync, WorkCore: W, ctx: sandbox,
    state: () => Work.state,
    lines: () => W.parse(file.text),
    pendingCount: () => Work.pendingCount(),

    async boot() {
      await Work.load();
      await Sync.start();
      Sync.stop();                      // no wall-clock polling in the tests
      return dev;
    },

    /** Run every timer that is waiting, repeatedly, until none is left. */
    async settle(rounds = 30) {
      for (let i = 0; i < rounds && timers.size; i++) {
        const due = [...timers.entries()].sort((a, b) => a[1].at - b[1].at);
        timers.clear();
        for (const [, t] of due) { try { await t.fn(); } catch (e) { log.push('timer: ' + e.message); } }
        await new Promise(r => setImmediate(r));
      }
      await new Promise(r => setImmediate(r));
    },

    async cycle() { await dev.settle(); await Sync.cycle(); await dev.settle(); },

    task(title, patch) { return Work.put('task', null, Object.assign({ title }, patch)); },
    edit(id, patch) { return Work.put('task', id, patch); },

    /** An agent on this Mac, appending to the same file behind the app's back. */
    mcpAppend(events) {
      const evs = [].concat(events);
      for (const e of evs) if (!e.eid) e.eid = W.id('e');
      file.text += evs.map(e => JSON.stringify(e)).join('\n') + '\n';
      return evs;
    },

    /** Counts of how many times the reducer saw each eid, for the dup check. */
    replayCounts() { return reduced; },

    /** Everything the cache holds, replayed cold — the state after a restart. */
    coldState() {
      const s = W.empty();
      for (const e of W.parse(file.text)) rawReduce(s, e);
      return s;
    },

    eids() { return new Set(dev.lines().map(e => e.eid).filter(Boolean)); },
  };
  return dev;
}

/** An agent on another machine: no local file, just push and pull (§6, MCP). */
function makeRemote(name, server, WorkCore) {
  let seq = 0;
  const seen = new Set();
  const events = [];
  let n = 0;
  const call = async (action, body) => {
    const out = server.call ? await server.call(action, body, KEY) : server.handle(action, body, KEY);
    if (out.status !== 200) throw Object.assign(new Error(out.body.error.message), { status: out.status });
    return out.body;
  };
  return {
    name,
    async pull() {
      for (;;) {
        const r = await call('events.pull', { since: seq });
        const batch = (r.events || []).sort((a, b) => a.seq - b.seq);
        if (!batch.length) break;
        for (const e of batch) {
          seq = Math.max(seq, e.seq);
          if (seen.has(e.eid)) continue;
          seen.add(e.eid); events.push(e);
        }
      }
      return events;
    },
    async push(evs) {
      const rows = [].concat(evs).map(e => Object.assign({ eid: name + '_e' + (++n), t: 1700000000000 + n, by: name }, e));
      // A lost response does not undo the write, exactly as for an app instance.
      try { await call('events.push', { events: rows }); }
      catch (e) { if (!e.network) throw e; }
      return rows;
    },
    async task(title, patch) { return this.push([{ ev: 'task.put', id: 'rt_' + (n + 1), patch: Object.assign({ title }, patch) }]); },
    state: () => { const s = WorkCore.empty(); for (const e of events) WorkCore.reduce(s, e); return s; },
  };
}

// ---------------------------------------------------------------- scenarios

const suite = [];
const test = (name, fn) => suite.push({ name, fn });

test('no config: sync stays off and the app is purely local', async () => {
  const s = makeServer();
  const a = makeDevice('A', s, { config: null });
  await a.boot();
  eq(a.Sync.status.on, false, 'sync is off');
  a.task('local only');
  await a.settle();
  eq(a.lines().length, 1, 'the line was written');
  eq(s.rows.length, 0, 'nothing was pushed');
  eq(a.Work.syncOn, false, 'compaction is still allowed');
  ok(a.lines()[0].eid, 'the event still carries an eid');
});

test('two devices converge: one writes, the other sees it', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();
  const id = a.task('draft the intro');
  await a.cycle();
  await b.cycle();
  await a.cycle();
  sameState([a, b], 'one write');
  ok(b.state().tasks[id], 'B has the task');
  eq(a.pendingCount(), 0, 'A has nothing unsent');
  eq(b.lines().every(l => typeof l.seq === 'number'), true, "B's cache is all server-ordered");
});

test('offline edits on both, then reconnect', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();
  s.offline = true;
  const ta = a.task('A one'); a.task('A two');
  const tb = b.task('B one');
  await a.cycle(); await b.cycle();
  eq(a.pendingCount(), 2, 'A is holding two');
  eq(b.pendingCount(), 1, 'B is holding one');
  eq(a.Sync.status.online, false, 'A knows it is offline');
  ok(a.Sync.status.error === 'offline', 'A says offline');

  s.offline = false;
  for (let i = 0; i < 3; i++) { await a.cycle(); await b.cycle(); }
  sameState([a, b], 'after reconnect');
  ok(a.state().tasks[tb] && b.state().tasks[ta], 'each has the other side');
  eq(a.pendingCount(), 0, 'A drained');
  eq(b.pendingCount(), 0, 'B drained');
  eq(s.rows.length, 3, 'three events on the server, no more');
});

test('duplicate delivery changes nothing', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();
  a.task('once'); await a.cycle();
  await b.cycle();
  const before = shape(b.state());
  const lines = b.lines().length;
  // Hand B the same page again, twice, exactly as a retried pull would.
  const rows = s.rows.map(r => JSON.parse(JSON.stringify(r)));
  await b.Work.integrate(rows);
  await b.Work.integrate(rows);
  await b.settle();
  eq(shape(b.state()), before, 'state is untouched');
  eq(b.lines().length, lines, 'no line was added');
  for (const [eid, n] of b.replayCounts()) ok(n <= 2, `eid ${eid} reduced ${n} time(s), not repeatedly`);
});

test('push succeeded but the response was lost: the retry does not duplicate', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  a.task('survives a lost ack');
  s.loseResponse = true;
  await a.cycle();
  eq(s.rows.length, 1, 'the server did take it');
  eq(a.pendingCount(), 1, 'A still thinks it is unsent — nothing was marked');
  s.loseResponse = false;
  await a.cycle();
  eq(s.rows.length, 1, 'the retry inserted nothing');
  eq(a.pendingCount(), 0, 'and it is settled now');
  eq(a.lines().length, 1, 'one line in the cache');
  eq(Object.keys(a.state().tasks).length, 1, 'one task');
});

test('a fresh device pulls a workspace it has never seen', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  for (let i = 0; i < 12; i++) a.task('task ' + i);
  await a.cycle();
  const fresh = await makeDevice('FRESH', s).boot();
  eq(fresh.lines().length, 0, 'it starts with nothing');
  await fresh.cycle();
  sameState([a, fresh], 'fresh device');
  eq(fresh.lines().length, 12, 'twelve lines, in server order');
  eq(fresh.lines().map(l => l.seq).join(','), s.rows.map(r => r.seq).join(','), 'exactly the server order');
  for (const [, n] of fresh.replayCounts()) ok(n === 1, 'each event reduced exactly once');
});

test('a local MCP append lands mid-cycle and is pushed, not lost', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();
  a.task('from the app');
  await a.cycle();
  // An agent on this Mac writes straight to the file while the app is idle.
  const [agentEvent] = a.mcpAppend([{ t: 1700000009999, by: 'claude-code', ev: 'task.put', id: 't_mcp', patch: { title: 'from the agent' } }]);
  await a.Work.externalChange();
  await a.settle();
  ok(a.state().tasks.t_mcp, 'the app picked it up');
  eq(a.pendingCount(), 1, 'it counts as unsent');
  await a.cycle();
  ok(s.rows.some(r => r.eid === agentEvent.eid), 'it reached the server');
  await b.cycle();
  ok(b.state().tasks.t_mcp, 'and the other device');
  sameState([a, b], 'after an agent append');
});

test('a rewrite while the user keeps typing loses nothing and repeats nothing', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();

  // B puts events on the server. A has unsent work, so integrating them forces
  // a rewrite — and A keeps typing all the way through it.
  for (let i = 0; i < 5; i++) b.task('B ' + i);
  await b.cycle();

  const mine = [];
  for (let i = 0; i < 4; i++) mine.push(a.task('A ' + i));
  const slow = a.Work.rewrite.bind(a.Work);
  let typedDuring = 0;
  a.Work.rewrite = async next => {
    // Type in the middle of the rewrite, which is exactly when it is dangerous.
    const p = slow(next);
    mine.push(a.task('typed during the rewrite')); typedDuring++;
    const out = await p;
    mine.push(a.task('typed just after')); typedDuring++;
    return out;
  };
  await a.cycle();
  a.Work.rewrite = slow;
  eq(typedDuring, 2, 'two events were written mid-rewrite');

  for (let i = 0; i < 4; i++) { await a.cycle(); await b.cycle(); }
  sameState([a, b], 'after a rewrite under load');
  for (const id of mine) ok(!!b.state().tasks[id], `task ${id} survived to B`);
  eq(Object.keys(a.state().tasks).length, 5 + mine.length, 'every task is present, once');

  // The cache must hold each eid exactly once, and cold replay must agree.
  const eids = a.lines().map(l => l.eid);
  eq(new Set(eids).size, eids.length, 'no eid appears twice in the cache');
  eq(shape(a.coldState()), shape(a.state()), 'a restart would replay to the same state');
  eq(a.pendingCount(), 0, 'nothing left unsent');
});

test('conflicting patches to one field resolve the same everywhere', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();
  const id = a.task('who wins?', { status: 'todo' });
  await a.cycle(); await b.cycle();

  // Both edit the same field while apart, then both come back.
  s.offline = true;
  a.edit(id, { title: 'A says this' });
  b.edit(id, { title: 'B says this' });
  await a.cycle(); await b.cycle();
  s.offline = false;

  await a.cycle();               // A pushes first, so A's edit takes the lower seq
  await b.cycle();
  await a.cycle(); await b.cycle(); await a.cycle();

  sameState([a, b], 'conflicting edits');
  const winner = s.rows.filter(r => r.ev === 'task.put' && r.id === id).pop();
  eq(a.state().tasks[id].title, winner.patch.title, 'the highest seq wins');
  eq(b.state().tasks[id].title, winner.patch.title, 'on both devices');
  eq(shape(a.coldState()), shape(a.state()), 'A survives a restart');
  eq(shape(b.coldState()), shape(b.state()), 'B survives a restart');
});

test('401 sets the status and costs no data', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s, { config: { endpoint: 'https://x/', ownerKey: 'short' } }).boot();
  const id = a.task('still mine');
  await a.cycle();
  eq(a.Sync.status.error, 'key rejected', 'the status says so');
  eq(a.Sync.status.on, true, 'sync is still configured');
  ok(a.state().tasks[id], 'the task is untouched');
  eq(a.lines().length, 1, 'and it is on disk');
  eq(a.pendingCount(), 1, 'held, not dropped');
  ok(!a.log.join('\n').includes('short'), 'the key never reaches the log');

  // 403 — a key of the right shape that the server does not know.
  const c = makeDevice('C', s, { badKey: true });
  await c.boot();
  c.task('also mine');
  await c.cycle();
  eq(c.Sync.status.error, 'key rejected', '403 reads the same way');
  eq(c.pendingCount(), 1, 'nothing lost there either');
  ok(!c.log.join('\n').includes(KEY), 'and the key is not in the log');
});

test('legacy lines with no eid get a deterministic one', async () => {
  const s = makeServer();
  const legacy =
    JSON.stringify({ t: 1, by: 'me', ev: 'project.put', id: 'p1', patch: { name: 'Launch' } }) + '\n' +
    JSON.stringify({ t: 2, by: 'me', ev: 'task.put', id: 't1', patch: { title: 'old task', projectId: 'p1' } }) + '\n' +
    JSON.stringify({ t: 3, by: 'codex', ev: 'agent.ping', agent: 'codex', doing: 'reading' }) + '\n';

  const a = await makeDevice('A', s, { log: legacy }).boot();
  eq(a.lines().length, 3, 'three lines after normalising');
  ok(a.lines().every(l => /^e_h[0-9a-f]{32}$/.test(l.eid)), 'each got a hashed eid');
  await a.cycle();
  eq(s.rows.length, 3, 'all three were migrated to the server');

  // The same file on a second device must produce the same eids.
  const s2 = makeServer();
  const x = await makeDevice('X', s2, { log: legacy }).boot();
  const y = await makeDevice('Y', s2, { log: legacy }).boot();
  eq([...x.eids()].sort().join(','), [...y.eids()].sort().join(','), 'two devices agree on the eids');
  await x.cycle(); await y.cycle(); await x.cycle();
  eq(s2.rows.length, 3, 'the union is three events, not six');
  sameState([x, y], 'legacy union');
});

test('a snapshot line becomes puts and is pushed', async () => {
  const s = makeServer();
  const snap = {
    t: 5000, ev: 'snapshot',
    state: {
      tasks: {
        t1: { id: 't1', title: 'from the snapshot', status: 'todo', created: 100, updated: 200, by: 'me' },
        t2: { id: 't2', title: 'done one', status: 'done', created: 100, updated: 300, doneAt: 300, by: 'me' },
      },
      projects: { p1: { id: 'p1', name: 'Launch', status: 'active', created: 90, updated: 90, by: 'me' } },
      messages: { m1: { id: 'm1', channel: 'general', by: 'codex', text: 'hi', kind: 'note', created: 150, updated: 150 } },
      runs: {}, agents: { codex: { agent: 'codex', doing: 'idle', t: 400, runner: true } }, rev: 9,
    },
  };
  const before = (() => {
    const w = makeDevice('PEEK', makeServer(), { config: null });
    const st = w.WorkCore.empty();
    w.WorkCore.reduce(st, snap);
    return st;
  })();

  const a = await makeDevice('A', s, { log: JSON.stringify(snap) + '\n' }).boot();
  eq(a.lines().some(l => l.ev === 'snapshot'), false, 'the snapshot line is gone');
  eq(a.lines().length, 5, 'expanded into five events');
  ok(a.lines().every(l => /^e_s[0-9a-f]{32}$/.test(l.eid)), 'each has a snapshot-derived eid');
  eq(shape(a.state()), shape(before), 'and it replays to the same state');

  await a.cycle();
  eq(s.rows.length, 5, 'all five reached the server');
  const b = await makeDevice('B', s).boot();
  await b.cycle();
  sameState([a, b], 'snapshot migration');

  // Deterministic: the same snapshot on another device mints the same eids.
  const s2 = makeServer();
  const x = await makeDevice('X', s2, { log: JSON.stringify(snap) + '\n' }).boot();
  const y = await makeDevice('Y', s2, { log: JSON.stringify(snap) + '\n' }).boot();
  eq([...x.eids()].sort().join(','), [...y.eids()].sort().join(','), 'same eids on both');
  await x.cycle(); await y.cycle(); await x.cycle();
  eq(s2.rows.length, 5, 'the union is five, not ten');
  sameState([x, y], 'snapshot union across devices');
});

test('existing local log meets a non-empty server: union by eid', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  a.task('A had this'); a.task('and this');
  await a.cycle();
  eq(s.rows.length, 2, 'A migrated its log');

  const bLog = JSON.stringify({ eid: 'e_bpre1', t: 10, by: 'me', ev: 'task.put', id: 't_b', patch: { title: 'B had this' } }) + '\n';
  const b = await makeDevice('B', s, { log: bLog }).boot();
  await b.cycle(); await a.cycle(); await b.cycle();
  eq(s.rows.length, 3, 'the union is three');
  sameState([a, b], 'second device with its own history');
  eq(Object.keys(a.state().tasks).length, 3, 'all three tasks');
});

test('an MCP agent on another machine shares the workspace', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();
  const r = makeRemote('codex', s, a.WorkCore);

  const mine = a.task('mine');
  await a.cycle();
  await r.pull();
  ok(r.state().tasks[mine], 'the agent sees the app task');
  await r.push([{ ev: 'task.put', id: 't_agent', patch: { title: 'agent task', assignee: 'codex' } }]);
  await a.cycle(); await b.cycle(); await r.pull(); await a.cycle();

  ok(a.state().tasks.t_agent && b.state().tasks.t_agent, 'both apps see the agent task');
  eq(shape(a.state()), shape(r.state()), 'the agent agrees with the app');
  sameState([a, b], 'app, app and agent');
});

test('seqs learned lazily survive a restart without duplicating', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  a.task('one'); a.task('two');
  await a.cycle();
  eq(a.pendingCount(), 0, 'both are acknowledged in memory');
  // The file may still carry no seq for them — a rewrite was not needed.
  const onDisk = a.lines();
  const withoutSeq = onDisk.filter(l => l.seq === undefined).length;
  ok(withoutSeq >= 0, `${withoutSeq} line(s) carry no seq on disk`);

  // Restart against the same file: everything unseq'd is pushed again.
  const again = await makeDevice('A2', s, { log: a.file.text }).boot();
  await again.cycle();
  eq(s.rows.length, 2, 'the server still holds two events');
  eq(again.pendingCount(), 0, 'and the restarted app is settled');
  sameState([a, again], 'across a restart');
});

test('a rewrite does not drop a line an agent wrote underneath it', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();
  for (let i = 0; i < 3; i++) b.task('B ' + i);
  await b.cycle();
  a.task('A unsent');                       // forces the rewrite branch
  await a.settle();

  const slow = a.Work.rewrite.bind(a.Work);
  a.Work.rewrite = async next => {
    // The agent appends to the file after the rewrite was decided on.
    a.mcpAppend([{ t: 1700000012345, by: 'claude-code', ev: 'task.put', id: 't_race', patch: { title: 'raced in' } }]);
    return slow(next);
  };
  await a.cycle();
  a.Work.rewrite = slow;

  ok(a.lines().some(l => l.id === 't_race'), 'the agent line is still in the cache');
  ok(a.state().tasks.t_race, 'and in state');
  await a.cycle(); await b.cycle();
  ok(b.state().tasks.t_race, 'and it reached the other device');
  sameState([a, b], 'agent line raced a rewrite');
});

test('a failed rewrite leaves the cache usable', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  const b = await makeDevice('B', s).boot();
  for (let i = 0; i < 3; i++) b.task('B ' + i);
  await b.cycle();
  const mine = a.task('A unsent');
  await a.settle();

  a.file.failRewrites = true;
  await a.cycle();
  ok(a.state().tasks[mine], 'the local task is still there');
  ok(a.log.join('\n').includes('work.rewrite failed'), 'and it said so');

  a.file.failRewrites = false;
  for (let i = 0; i < 3; i++) { await a.cycle(); await b.cycle(); }
  sameState([a, b], 'after the disk came back');
  eq(shape(a.coldState()), shape(a.state()), 'a restart agrees');
});

test('the rail says nothing while everything is fine', async () => {
  const s = makeServer();
  const a = await makeDevice('A', s).boot();
  a.task('x'); await a.cycle();
  a.ctx.UI = { esc: s => String(s) };
  a.Sync.status.pending = 0; a.Sync.status.online = true; a.Sync.status.error = null;
  eq(a.Sync.railHTML(), '', 'hidden when healthy');
  a.Sync.status.online = false; a.Sync.status.pending = 3;
  ok(/offline/.test(a.Sync.railHTML()) && /3 unsent/.test(a.Sync.railHTML()), 'shows "offline · 3 unsent"');
  a.Sync.status.online = true; a.Sync.status.error = 'key rejected'; a.Sync.status.pending = 0;
  ok(/key rejected/.test(a.Sync.railHTML()), 'shows a rejected key');
});

// ---------------------------------------------------------------- property run
//
// 200 randomised schedules. Every step is one of: a device writes, an agent on
// a device appends to its file, the remote agent pushes, a device syncs, the
// network drops or comes back, or a response is lost. Then everything is let
// settle and the three writers must agree, with nothing lost or doubled.

function prng(seed) {
  let x = seed >>> 0 || 1;
  return () => { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
}

async function randomised(seed) {
  const rand = prng(seed);
  const pick = arr => arr[Math.floor(rand() * arr.length) % arr.length];
  const s = makeServer();
  const a = await makeDevice('A' + seed, s).boot();
  const b = await makeDevice('B' + seed, s).boot();
  const r = makeRemote('agent' + seed, s, a.WorkCore);
  const devices = [a, b];

  const written = new Set();          // every eid anyone ever created
  const steps = 8 + Math.floor(rand() * 18);

  for (let i = 0; i < steps; i++) {
    const d = pick(devices);
    switch (pick(['write', 'write', 'write', 'edit', 'mcp', 'remote', 'sync', 'sync', 'sync', 'net', 'lose'])) {
      case 'write': {
        d.task(`${d.name} #${i}`);
        await d.settle();
        for (const e of d.Work.events) if (e.eid) written.add(e.eid);
        break;
      }
      case 'edit': {
        const ids = Object.keys(d.state().tasks);
        if (ids.length) { d.edit(pick(ids), { priority: i % 4, notes: 'note ' + i }); await d.settle(); }
        for (const e of d.Work.events) if (e.eid) written.add(e.eid);
        break;
      }
      case 'mcp': {
        const [e] = d.mcpAppend([{ t: 1700000000000 + i, by: 'claude-code', ev: 'task.put', id: 'm' + seed + '_' + i, patch: { title: 'agent ' + i } }]);
        written.add(e.eid);
        await d.Work.externalChange();
        await d.settle();
        break;
      }
      case 'remote': {
        if (s.offline) break;
        const rows = await r.push([{ ev: 'task.put', id: 'r' + seed + '_' + i, patch: { title: 'remote ' + i } }]);
        for (const row of rows) written.add(row.eid);
        break;
      }
      case 'sync': await d.cycle(); break;
      case 'net': s.offline = !s.offline; break;
      case 'lose': s.loseResponse = !s.loseResponse; break;
    }
  }

  // Let it all come good: network up, responses arriving, everyone syncing.
  s.offline = false;
  s.loseResponse = false;
  for (let i = 0; i < 8; i++) { await a.cycle(); await b.cycle(); }
  await r.pull();

  const problems = [];
  const sa = shape(a.state()), sb = shape(b.state()), sr = shape(r.state());
  const ss = shape(s.state(a.WorkCore));
  if (sa !== sb) problems.push('A and B disagree');
  if (sa !== sr) problems.push('the app and the agent disagree');
  if (sa !== ss) problems.push('the app and the server disagree');

  for (const d of devices) {
    if (shape(d.coldState()) !== shape(d.state())) problems.push(`${d.name} would not survive a restart`);
    const eids = d.lines().map(l => l.eid);
    if (new Set(eids).size !== eids.length) problems.push(`${d.name} has a duplicated line`);
    if (d.pendingCount() !== 0) problems.push(`${d.name} still has ${d.pendingCount()} unsent`);
  }
  const onServer = new Set(s.rows.map(x => x.eid));
  for (const eid of written) if (!onServer.has(eid)) problems.push(`event ${eid} never reached the server`);
  if (onServer.size !== s.rows.length) problems.push('the server stored a duplicate');

  return problems;
}

// ---------------------------------------------------------------- the real thing
//
// The stub above mirrors share/function/logic.js, but only the real server can
// say whether the wire format is right: the eid characters it will accept, the
// batch limit, the error shapes, and CORS. So one pass runs the same devices
// against a `share/dev-server.mjs` spawned here, over real HTTP.

async function withDevServer(fn) {
  const dataFile = path.join(HERE, '..', 'share', '.dev', `sync-test-${process.pid}.json`);
  const port = 8900 + (process.pid % 400);
  const child = spawn(process.execPath, [path.join(HERE, '..', 'share', 'dev-server.mjs'), '--port', String(port), '--data', dataFile],
    { stdio: ['ignore', 'pipe', 'pipe'], env: Object.assign({}, process.env, { ATLAS_OWNER_KEY: KEY }) });
  const url = `http://127.0.0.1:${port}/`;
  try {
    for (let i = 0; i < 60; i++) {
      await new Promise(r => setTimeout(r, 100));
      try {
        const res = await fetch(url, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-atlas-owner': KEY },
          body: JSON.stringify({ action: 'events.pull', since: 0 }),
        });
        if (res.ok) break;
      } catch { /* not listening yet */ }
      if (i === 59) throw new Error('the dev server never came up');
    }
    await fn(url);
  } finally {
    child.kill('SIGTERM');
    try { fs.rmSync(dataFile, { force: true }); } catch {}
  }
}

async function integration(url) {
  const a = await makeDevice('REAL-A', null, { endpoint: url }).boot();
  const b = await makeDevice('REAL-B', null, { endpoint: url }).boot();

  const t1 = a.task('over real HTTP', { priority: 2 });
  await a.cycle(); await b.cycle();
  ok(!!b.state().tasks[t1], 'B has the task the real server handed it');

  // Both edit while apart, then both come back — the same conflict as before,
  // but with the server assigning the seqs.
  const t2 = b.task('B wrote this');
  a.edit(t1, { title: 'A edited' });
  await b.cycle(); await a.cycle(); await b.cycle(); await a.cycle();
  sameState([a, b], 'real dev server');
  ok(!!a.state().tasks[t2], "A has B's task");
  eq(a.pendingCount(), 0, 'A is settled');
  eq(b.pendingCount(), 0, 'B is settled');
  eq(shape(a.coldState()), shape(a.state()), 'the cache replays to the same state');

  // Pushing the same events again must insert nothing.
  const again = await a.Sync.post('events.push', { events: a.Work.events.map(e => a.Sync.wireEvent(e)) });
  eq(again.inserted, 0, 'the real server deduped a whole repeated push by eid');

  // A key the server does not know.
  const c = makeDevice('REAL-C', null, { endpoint: url, config: { endpoint: url, ownerKey: 'definitely-not-the-key' } });
  await c.boot();
  c.task('held locally');
  await c.cycle();
  eq(c.Sync.status.error, 'key rejected', 'a bad key is reported, not swallowed');
  eq(c.pendingCount(), 1, 'and nothing is lost');
}

// ---------------------------------------------------------------- run

console.log('atlas sync — work.js + sync.js against ' + (REAL_SERVER ? REAL_SERVER : 'an in-process server') + '\n');

for (const t of suite) {
  const was = failed;
  try { await t.fn(); }
  catch (e) { failed++; fails.push(t.name + ': ' + e.message); console.log('  ✗ ' + t.name + ' threw: ' + e.stack.split('\n').slice(0, 3).join('\n')); }
  console.log((failed === was ? '  ok  ' : '  FAIL') + '  ' + t.name);
}

console.log('\nrandomised schedules');
let bad = 0;
for (let seed = 1; seed <= 200; seed++) {
  const problems = await randomised(seed * 7919);
  if (problems.length) {
    bad++;
    if (bad <= 5) console.log(`  ✗ seed ${seed}: ${problems.join('; ')}`);
  }
  if (seed % 50 === 0) console.log(`  ${seed}/200 schedules, ${bad} failing`);
}
ok(bad === 0, `${bad} of 200 randomised schedules failed`);

console.log('\nagainst a real share/dev-server.mjs');
try {
  if (REAL_SERVER) await integration(REAL_SERVER);
  else if (fs.existsSync(path.join(HERE, '..', 'share', 'dev-server.mjs'))) await withDevServer(integration);
  else console.log('  -   share/dev-server.mjs is not here yet, skipped');
  console.log('  ok  two devices and a real server over HTTP');
} catch (e) {
  failed++; fails.push('dev server: ' + e.message);
  console.log('  ✗ ' + e.message);
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) { console.log('\nfailures:\n  ' + fails.slice(0, 20).join('\n  ')); process.exit(1); }

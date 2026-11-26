#!/usr/bin/env node
/* The side-by-side check: the same calls, in the same order, against today's TypeScript backend and
   the Rust core, and a comparison of what each answered, reported per module.

     node krnl/tools/side-by-side/run.mjs --core PATH/krnl-serve [--module issues,messages] [--out FILE]
     node krnl/tools/side-by-side/run.mjs --rust URL --rust-token TOKEN --person letters [...]

   A step that `by()` gives to someone else is called as that person: `dev:<letters>` on today's
   backend, and on the core the launch token with `x-krnl-person: <letters>`, which only a krnl-serve
   built with `--features test-identities` honours (the desktop app never does).

   Today's backend is the verify skill's instance (`atlas-verify.mjs up`); --ts URL names another.
   With --core the runner starts that krnl-serve itself, on a new database in a temporary folder, as
   a new person, and stops it at the end. With --rust it uses a core already running, which must have
   been started as the person given (`--name Letters --email letters@atlas.test`). Each run makes two
   workspaces, and today's backend lets one person make three, so a person is used for one run only.
   So are the people a run's steps name, whose letters are the run's person's and theirs: a run as
   alex meets an earlier run's alexout again on today's backend, so give --person letters that no
   earlier run's person began with. Left out, it is random and new each run.

   Each other `.mjs` file in this folder is one module's script, named after the module in hub/convex
   (`issues.mjs` for convex/issues.ts), or one moment of the app's that crosses modules
   (`firstLaunch.mjs`). setup.mjs runs first, then the modules asked for (all of them
   by default), in name order. A call is counted under the module of the function it calls, so the
   setup's calls count for theirs. The exit code is 0 when every call matched, 1 when any differed.

   A script's `jobs()` step waits until neither side has a scheduled job due or running. Today's
   backend's are read from the verify skill's Postgres schema, or --ts-schema NAME in --ts-db URL
   (the verify skill's database by default), which a run with --ts needs. The core's come from its
   /api/test/jobs, which only a krnl-serve built with --features test-identities has. */

import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { agentAnswerOf, answerOf, diff, moduleOf, namer, tablesOf } from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NOT_MODULES = new Set(['run.mjs', 'lib.mjs', 'setup.mjs']);

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const usage = (why) => {
  console.error(`${why}\nusage: run.mjs (--core PATH | --rust URL --rust-token TOKEN --person letters) [--ts URL [--ts-schema NAME] [--ts-db URL]] [--module a,b] [--out FILE]`);
  process.exit(2);
};

const available = fs
  .readdirSync(HERE)
  .filter((f) => f.endsWith('.mjs') && !NOT_MODULES.has(f))
  .map((f) => f.slice(0, -'.mjs'.length))
  .sort();
if (process.argv.includes('--module') && !arg('--module')?.split(',').some(Boolean)) usage('--module takes module names, such as issues,messages');
const wanted = arg('--module')?.split(',').filter(Boolean) ?? available;
const unknown = wanted.filter((w) => !available.includes(w));
if (unknown.length) usage(`no script for ${unknown.join(', ')}; there are: ${available.join(', ')}`);

const CORE = arg('--core');
if (!CORE && !(arg('--rust') && arg('--rust-token') && arg('--person'))) usage('give --core, or --rust, --rust-token and --person');
// Letters only: today's backend signs "dev:<letters>" in as a new person.
const PERSON = arg('--person') ?? `sbs${[...crypto.randomBytes(8)].map((b) => String.fromCharCode(97 + (b % 26))).join('')}`;
if (!/^[a-z]{1,20}$/.test(PERSON)) usage('--person takes 1 to 20 lower-case letters, as many as today\'s backend signs in');
const NAME = PERSON[0].toUpperCase() + PERSON.slice(1);
const EMAIL = `${PERSON}@atlas.test`;

/** Who calls a step: the run's person when `who` is empty, else the person a script gave it to with
 *  `by()`, whose letters follow the run's person's so every run meets new people. Today's backend
 *  signs in at most 20 letters. */
const people = new Map();
function personOf(who) {
  if (who === undefined) return { letters: PERSON, name: NAME, email: EMAIL };
  if (!people.has(who)) {
    if (typeof who !== 'string' || !/^[a-z]+$/.test(who)) usage(`by() takes a person named in lower-case letters, not ${JSON.stringify(who)}`);
    const letters = PERSON + who;
    if (letters.length > 20) usage(`${letters} is longer than the 20 letters today's backend signs in: give a shorter --person or person`);
    people.set(who, { letters, name: letters[0].toUpperCase() + letters.slice(1), email: `${letters}@atlas.test` });
  }
  return people.get(who);
}

/** The verify skill's instance for this checkout, unless --ts names one. */
function tsUrl() {
  if (arg('--ts')) return arg('--ts');
  const verify = path.resolve(HERE, '../../../.claude/skills/verify/atlas-verify.mjs');
  const info = JSON.parse(execFileSync('node', [verify, 'info'], { encoding: 'utf8' }));
  if (!info.url) usage('the verify skill has no instance running: start it with `node .claude/skills/verify/atlas-verify.mjs up`, or give --ts');
  return info.url;
}

/** How often `jobs()` looks at each side's jobs, and how long it waits for them at most. */
const JOBS_POLL_MS = 25;
const JOBS_TIMEOUT_MS = 60_000;

/** `jobs()`: waits until neither side has a scheduled job that is running (`inProgress`) or due and
 *  not yet started (`pending`, its time come), as both mark them (hub/server/engine/runtime.ts:1290
 *  runJob, krnl-api scheduler.rs run_due). Today's backend's are read from its database, leaving out
 *  jobs made before `since` (this run's start), so one an earlier server stopped mid-run cannot hold
 *  this run up. The core's come from krnl-api side_by_side.rs. A side still busy after
 *  JOBS_TIMEOUT_MS stops the run, naming what it was waiting for. */
function scheduledJobs(since) {
  const schema = arg('--ts-schema') ?? (arg('--ts') ? undefined : verifySchema());
  if (!schema) usage('jobs() reads the scheduled functions of today\'s backend: with --ts, give --ts-schema (and --ts-db)');
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) usage(`--ts-schema takes a Postgres schema name, not ${schema}`);
  const db = arg('--ts-db', process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres');
  let postgres;
  try {
    postgres = createRequire(path.resolve(HERE, '../../../hub/package.json'))('postgres');
  } catch (e) {
    if (e?.code !== 'MODULE_NOT_FOUND') throw e;
    usage("jobs() reads the scheduled functions of today's backend with hub's postgres package: run npm ci in hub/ first");
  }
  const sql = postgres(db, { max: 1, onnotice: () => {} });
  const busy = `select doc->>'name' as name, doc->'state'->>'kind' as kind from ${schema}.documents
    where tbl = '_scheduled_functions' and creation_time >= $1
      and (doc->'state'->>'kind' = 'inProgress' or (doc->'state'->>'kind' = 'pending' and (doc->>'scheduledTime')::float8 <= $2))`;
  const tsBusy = async () => (await sql.unsafe(busy, [since, Date.now()])).map((r) => `${r.name} (${r.kind})`);
  const rustBusy = async (core) => {
    const res = await fetch(`${core.url}/api/test/jobs`, { headers: { authorization: `Bearer ${core.token}` } });
    if (!res.ok) throw new Error(`jobs(): the core answered ${res.status} when asked for its jobs`);
    const n = (await res.json()).busy;
    if (typeof n !== 'number') throw new Error(`jobs(): the core gave no count of its jobs: ${JSON.stringify(n)}`);
    return n ? [`${n} job${n === 1 ? '' : 's'}`] : [];
  };
  const quiet = async (side, look) => {
    const started = Date.now();
    for (;;) {
      const busyNow = await look();
      if (!busyNow.length) return Date.now() - started;
      if (Date.now() - started > JOBS_TIMEOUT_MS) throw new Error(`jobs(): ${side} still has ${busyNow.join(', ')} due or running after ${JOBS_TIMEOUT_MS / 1000}s`);
      await new Promise((r) => setTimeout(r, JOBS_POLL_MS));
    }
  };
  return {
    /** Resolves with how long each side took to be quiet: [today's backend, the core]. */
    wait: (core) => Promise.all([quiet("today's backend", tsBusy), quiet('the core', () => rustBusy(core))]),
    /** Whether the core can say what jobs it has (a krnl-serve built with test-identities). */
    coreAnswers: async (core) => {
      const res = await fetch(`${core.url}/api/test/jobs`, { headers: { authorization: `Bearer ${core.token}` } });
      return res.ok && typeof (await res.json().catch(() => null))?.busy === 'number';
    },
    end: () => sql.end(),
  };
}

/** The verify skill's Postgres schema for this checkout's instance. */
function verifySchema() {
  const verify = path.resolve(HERE, '../../../.claude/skills/verify/atlas-verify.mjs');
  return JSON.parse(execFileSync('node', [verify, 'info'], { encoding: 'utf8' })).schema;
}

/** Starts krnl-serve on a new database as PERSON, and resolves with its address and token. Its
 *  process and folder go when `stop` is called, when it fails to start, and when this runner is
 *  interrupted. */
function startCore() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'krnl-sbs-'));
  const child = spawn(CORE, ['--db', path.join(dir, 'krnl.db'), '--key-hex', crypto.randomBytes(32).toString('hex'), '--name', NAME, '--email', EMAIL], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  child.stderr.on('data', (c) => (err += c));
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    child.kill('SIGTERM');
    // The core may still be writing its database as it exits, so the folder can be refilled while it
    // is removed (ENOTEMPTY). Retry, and never let cleanup lose the report written after it.
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    } catch (e) {
      console.warn(`could not remove ${dir}: ${e.message}`);
    }
  };
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => {
      stop();
      process.exit(130);
    });
  }
  return new Promise((resolve, reject) => {
    const fail = (why) => {
      stop();
      reject(new Error(`krnl-serve ${why}:\n${err.slice(-2000)}`));
    };
    let out = '';
    child.stdout.on('data', (c) => {
      out += c;
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (!line) return;
      try {
        resolve({ ...JSON.parse(line), stop });
      } catch {
        fail(`printed something other than its address: ${line}`);
      }
    });
    child.on('error', (e) => fail(`did not start (${e.message})`));
    child.on('exit', (code) => fail(`exited (${code}) before it listened`));
  });
}

async function call(side, kind, fn, args, who) {
  const send = () =>
    fetch(`${side.base}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...side.signIn(who && personOf(who).letters) },
      body: JSON.stringify({ calls: [{ kind, path: fn, args }] }),
    });
  let res = await send();
  // Today's backend allows each caller so many calls a minute (hub/server/rpcLimit.ts), and the
  // whole run signs in as a few people. A refused batch ran nothing, so wait as it asks and send
  // it again; the scripts compare answers, not that limit.
  for (let tries = 0; res.status === 429 && tries < 3; tries++) {
    const wait = Number(res.headers.get('retry-after')) || 1;
    await new Promise((done) => setTimeout(done, Math.min(wait, 61) * 1000));
    res = await send();
  }
  if (!res.ok) throw new Error(`${fn}: HTTP ${res.status}`);
  const { results } = await res.json();
  return results[0];
}

/** hub/server/mcp.ts MCP_VERSION: what a current client sends, with no handshake. */
const MCP_VERSION = '2026-07-28';

/** An agent step (`agent` or `mcp` in lib.mjs): one request with the step's key, answered as
 *  { status, body }. */
async function callAgent(side, kind, fn, made) {
  const { key, agent, args, params, session } = made ?? {};
  const headers = { 'content-type': 'application/json', ...(typeof key === 'string' ? { authorization: `Bearer ${key}` } : {}) };
  let url;
  let body;
  if (kind === 'agent') {
    url = `${side.base}/api/agent`;
    body = { agent, action: fn.slice('agentApi:'.length), args, session };
  } else {
    const method = fn.slice('mcp:'.length);
    url = `${side.base}/api/mcp`;
    Object.assign(headers, {
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_VERSION,
      'mcp-method': method,
      ...(typeof params?.name === 'string' ? { 'mcp-name': params.name } : {}),
      ...(typeof agent === 'string' ? { 'x-atlas-agent': agent } : {}),
    });
    const meta = { 'io.modelcontextprotocol/protocolVersion': MCP_VERSION, 'io.modelcontextprotocol/clientCapabilities': {} };
    body = { jsonrpc: '2.0', id: 1, method, params: { ...params, _meta: meta } };
  }
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  const text = await res.text();
  try {
    return { status: res.status, body: JSON.parse(text) };
  } catch {
    return { status: res.status, body: text };
  }
}

/** The headers a file served alike must carry alike. */
const SERVED_HEADERS = ['content-type', 'content-length', 'content-range', 'content-disposition'];

/** An `http` step (lib.mjs): one request, signed in only when the step asks, answered as
 *  { status, body }. A file served (200 or 206) is compared as its bytes, in base64 behind a prefix
 *  the normaliser leaves alone (never parsed as JSON, so `1.0` and `1e0` differ), with the headers
 *  that describe it. Any other answer is compared as JSON or text, or as its bytes when it is not
 *  UTF-8. The response headers a step names in `compare` are compared too, beside that body. */
async function callHttp(side, req, who) {
  const { url, method, headers, body, signIn, compare = [], redirect } = typeof req === 'string' ? { url: req } : req;
  const res = await fetch(`${side.base}${url}`, {
    method,
    headers: { ...headers, ...(signIn ? side.signIn(who && personOf(who).letters) : {}) },
    body,
    redirect,
  });
  const headersOf = (names) => Object.fromEntries(names.map((h) => [h, res.headers.get(h)]));
  const bytes = Buffer.from(await res.arrayBuffer());
  const raw = `base64:${bytes.toString('base64')}`;
  if (res.status === 200 || res.status === 206) {
    return { status: res.status, body: { headers: headersOf([...SERVED_HEADERS, ...compare]), bytes: raw } };
  }
  const answer = (value) => ({ status: res.status, body: compare.length ? { headers: headersOf(compare), body: value } : value });
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return answer(raw);
  }
  try {
    return answer(JSON.parse(text));
  } catch {
    return answer(text);
  }
}

/** Whether an agent step's answer is a success: HTTP 200, and no error in it. */
const agentOk = (r) => r.status === 200 && !(r.body && typeof r.body === 'object' && ('error' in r.body || r.body.result?.isError));

// Everything that can fail before the calls do comes first, so a core is started only to be used.
const ts = tsUrl();
const scripts = [['setup', (await import('./setup.mjs')).default]];
for (const w of wanted) scripts.push([w, (await import(`./${w}.mjs`)).default]);

// Every person the scripts name, checked before a core is started for them.
for (const [, steps] of scripts) for (const s of steps) if (s[5] !== undefined) personOf(s[5]);
// And where today's backend's jobs are, if a script waits for them.
const RUN_STARTED = Date.now();
const waits = scripts.some(([, steps]) => steps.some((s) => s[0] === 'jobs')) ? scheduledJobs(RUN_STARTED) : null;
let jobWaits = 0;
const longestJobWait = { ts: 0, rust: 0 };

const core = CORE ? await startCore() : { url: arg('--rust'), token: arg('--rust-token'), stop: () => {} };
const sides = {
  ts: { base: ts, signIn: (letters) => ({ authorization: `Bearer dev:${letters ?? PERSON}` }) },
  rust: { base: core.url, signIn: (letters) => ({ authorization: `Bearer ${core.token}`, ...(letters ? { 'x-krnl-person': letters } : {}) }) },
};
if (people.size) {
  let servesPeople;
  try {
    servesPeople = (await fetch(`${core.url}/api/health`).then((r) => r.json())).people;
  } catch (e) {
    core.stop();
    throw e;
  }
  if (!servesPeople) {
    core.stop();
    usage('these scripts sign other people in, and this core serves one person: build krnl-serve with --features test-identities');
  }
}
if (waits) {
  let answers;
  try {
    answers = await waits.coreAnswers(core);
  } catch (e) {
    core.stop();
    throw e;
  }
  if (!answers) {
    core.stop();
    await waits.end();
    usage('these scripts wait for scheduled jobs, and this core cannot say what jobs it has: build krnl-serve with --features test-identities');
  }
}

const state = { ts: { name: NAME, email: EMAIL }, rust: { name: NAME, email: EMAIL } };
const names = { ts: namer(), rust: namer() };
const report = [];
const modules = new Map();
let envelopeOrder = 0;
const tablesDiffer = new Map();
try {
  for (const [script, steps] of scripts) {
    for (const [kind, fn, makeArgs, keep, pick, who] of steps) {
      if (kind === 'jobs') {
        const [ts, rust] = await waits.wait(core);
        jobWaits++;
        longestJobWait.ts = Math.max(longestJobWait.ts, ts);
        longestJobWait.rust = Math.max(longestJobWait.rust, rust);
        continue;
      }
      const answers = {};
      const envelopes = {};
      const tables = {};
      for (const which of ['ts', 'rust']) {
        const s = state[which];
        const { name, email } = personOf(who);
        s.caller = { name, email };
        const agentStep = kind === 'agent' || kind === 'mcp' || kind === 'http';
        const r =
          kind === 'http'
            ? await callHttp(sides[which], makeArgs(s), who)
            : agentStep
              ? await callAgent(sides[which], kind, fn, makeArgs(s))
              : await call(sides[which], kind, fn, makeArgs(s), who);
        const ok = agentStep ? agentOk(r) : r.status === 'success';
        const value = agentStep ? r.body : r.value;
        // A step `mayFail` marks (`?name`) is kept only where it succeeded, and compared either way.
        const mayFail = keep?.startsWith('?');
        const kept = mayFail ? keep.slice(1) : keep;
        // A kept answer is something later steps are built on. If it failed, those steps would send
        // the same broken arguments to both sides and match without testing anything, so stop here.
        if (keep && !mayFail && !ok) throw new Error(`${script}: ${fn}${who ? ` by ${who}` : ''} failed on the ${which} side, and later steps need it as ${keep}: ${JSON.stringify(r).slice(0, 500)}`);
        if (keep && ok) s[kept] = pick ? pick(value, s) : value;
        answers[which] = agentStep ? agentAnswerOf(r, names[which], fn) : answerOf(r, names[which], fn);
        envelopes[which] = Object.keys(r).join();
        tables[which] = tablesOf(r);
      }
      if (envelopes.ts !== envelopes.rust) envelopeOrder++;
      const tablesSame = tables.ts === tables.rust;
      if (!tablesSame) {
        const k = `${fn}  ts: ${tables.ts}  rust: ${tables.rust}`;
        tablesDiffer.set(k, (tablesDiffer.get(k) ?? 0) + 1);
      }
      const d = diff(answers.ts, answers.rust);
      const module = moduleOf(fn);
      const tally = modules.get(module) ?? { calls: 0, same: 0 };
      tally.calls++;
      if (!d.length) tally.same++;
      modules.set(module, tally);
      report.push({ script, module, path: fn, kind, ...(who ? { by: who } : {}), same: !d.length, differences: d, ...(d.length ? { ts: answers.ts, rust: answers.rust } : { answer: answers.ts }), ...(tablesSame ? {} : { tables }) });
      if (d.length) console.log(`DIFF  ${script}: ${fn}${who ? ` by ${who}` : ''}  (${d.length}: ${d.slice(0, 3).map((x) => x.path).join(', ')})`);
    }
  }
} finally {
  core.stop();
  await waits?.end();
}

const total = report.length;
const same = report.filter((r) => r.same).length;
const width = Math.max(...[...modules.keys()].map((k) => k.length), 'module'.length);
console.log(`\n${'module'.padEnd(width)}  calls   same`);
for (const [module, t] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
  console.log(`${module.padEnd(width)}  ${String(t.calls).padStart(5)}  ${String(t.same).padStart(5)}${t.same === t.calls ? '' : '  DIFFERS'}`);
}
console.log(`${'all'.padEnd(width)}  ${String(total).padStart(5)}  ${String(same).padStart(5)}`);
console.log(`\n${same} of ${total} calls answered the same, as ${[PERSON, ...[...people.values()].map((p) => p.letters)].join(' and ')}.`);
if (jobWaits) console.log(`Waited for scheduled jobs ${jobWaits} times: today's backend's for ${longestJobWait.ts} ms at most, the core's for ${longestJobWait.rust} ms.`);
if (envelopeOrder) console.log(`The envelope's keys came in another order in ${envelopeOrder} calls (rpc.rs writes them sorted).`);
if (tablesDiffer.size) {
  console.log(`Live-update tables differed in ${[...tablesDiffer.values()].reduce((a, b) => a + b, 0)} calls:`);
  for (const [k, n] of tablesDiffer) console.log(`  ${n} x ${k}`);
}
const OUT = arg('--out');
if (OUT) {
  const byModule = Object.fromEntries([...modules].sort(([a], [b]) => a.localeCompare(b)));
  fs.writeFileSync(OUT, JSON.stringify({ person: PERSON, scripts: scripts.map(([s]) => s), same, total, modules: byModule, envelopeOrder, report }, null, 1));
}
process.exit(same === total ? 0 : 1);

#!/usr/bin/env node
/* atlas-runner tests — zero dependencies, `node app/runner/test.mjs`.
 *
 * Everything the runner touches is faked and thrown away: a temp HOME with its
 * own ~/.atlas-agent.json, an in-process HTTP stub of events.push / events.pull,
 * and "agents" that are four small node scripts written to a temp directory. No
 * real `claude`, no real `codex`, and the real ~/.atlas-agent.json is never read
 * (the runner is always given --config, and HOME points at the sandbox).
 *
 * The interesting cases are the dangerous ones: a prompt full of shell
 * metacharacters must arrive as one argv element, a cwd that escapes the
 * allowed directories by symlink or `..` must be refused, two runners must not
 * both take the same run, and a network outage must not swallow a result.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RUNNER = path.join(HERE, 'atlas-runner.mjs');
const W = createRequire(import.meta.url)(path.resolve(HERE, '../web/work-core.js'));
const NODE = process.execPath;
const WIN = process.platform === 'win32';

const sleep = n => new Promise(r => setTimeout(r, n));

// ---------------------------------------------------------------- harness

const tests = [];
const test = (name, fn) => tests.push({ name, fn });
let ROOT;

function fail(msg) { throw new Error(msg); }
function ok(cond, msg) { if (!cond) fail(msg); }
function eq(actual, expected, msg) {
  if (actual !== expected) fail(`${msg}\n    expected: ${JSON.stringify(expected)}\n    actual:   ${JSON.stringify(actual)}`);
}
function has(hay, needle, msg) {
  if (!String(hay).includes(needle)) fail(`${msg}\n    looked for: ${JSON.stringify(needle)}\n    in:         ${JSON.stringify(String(hay).slice(0, 400))}`);
}

/** Wait for `fn()` to return something truthy, or explain what never happened. */
async function until(what, fn, timeoutMs = 20000) {
  const started = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - started > timeoutMs) fail(`timed out after ${timeoutMs}ms waiting for ${what}`);
    await sleep(50);
  }
}

// ---------------------------------------------------------------- the fake agents

const AGENT_SCRIPTS = {
  // Reports exactly what it was given, wrapped in ANSI so tail-stripping is exercised.
  'echo.mjs': `
    import fs from 'node:fs';
    const marker = process.env.MARKER;
    if (marker) fs.appendFileSync(marker, 'ran ' + process.env.ATLAS_RUN_ID + '\\n');
    process.stdout.write('\\u001b[32mstarting\\u001b[0m\\u001b]0;title\\u0007\\n');
    process.stdout.write(JSON.stringify({
      argv: process.argv.slice(2),
      cwd: process.cwd(),
      env: {
        ATLAS_AGENT: process.env.ATLAS_AGENT || null,
        ATLAS_RUN_ID: process.env.ATLAS_RUN_ID || null,
        ATLAS_URL: process.env.ATLAS_URL || null,
        ATLAS_KEY: process.env.ATLAS_KEY || null,
      },
    }) + '\\n');
    process.exit(0);
  `,
  // Writes start/end around a sleep, so overlap and early termination are both visible.
  'sleep.mjs': `
    import fs from 'node:fs';
    const marker = process.env.MARKER, id = process.env.ATLAS_RUN_ID;
    const ms = Number(process.argv[2] || 1000);
    if (marker) fs.appendFileSync(marker, 'start ' + id + '\\n');
    console.log('sleeping ' + ms);
    setTimeout(() => { if (marker) fs.appendFileSync(marker, 'end ' + id + '\\n'); process.exit(0); }, ms);
  `,
  // Exits non-zero with something on stderr.
  'fail.mjs': `
    console.log('did some work');
    console.error('and then could not finish');
    process.exit(3);
  `,
  // Posts its own result to the workspace, exactly as a real agent would via MCP.
  'poster.mjs': `
    const ev = { eid: 'e_self_' + process.env.ATLAS_RUN_ID, t: Date.now(), by: process.env.ATLAS_AGENT,
                 ev: 'msg.put', id: 'm_self_' + process.env.ATLAS_RUN_ID,
                 patch: { channel: 'general', kind: 'result', text: 'I posted this myself.' } };
    const r = await fetch(process.env.ATLAS_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-atlas-owner': process.env.ATLAS_KEY },
      body: JSON.stringify({ action: 'events.push', events: [ev] }),
    });
    console.log('posted', r.status);
    process.exit(0);
  `,
  // Waits for a file to appear, then exits — lets a test control the exact moment of exit.
  'gate.mjs': `
    import fs from 'node:fs';
    const gate = process.env.GATE;
    console.log('waiting at the gate');
    const tick = setInterval(() => {
      if (fs.existsSync(gate)) { clearInterval(tick); console.log('gate opened'); process.exit(0); }
    }, 50);
  `,
};

// ---------------------------------------------------------------- the workspace stub

/** events.push / events.pull over HTTP: monotonic seq assigned at insert, eid
 *  dedupe, 401 on a bad key. `outage` makes it refuse everything, which is what
 *  a flaky network looks like from the runner's side. */
async function startStub(key) {
  const events = [];
  const seen = new Set();
  const state = { outage: false, pushes: 0, pulls: 0 };

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (state.outage) { res.socket.destroy(); return; }
      if (req.headers['x-atlas-owner'] !== key) return send(401, { error: 'bad key' });
      let msg = {};
      try { msg = JSON.parse(body); } catch { return send(400, { error: 'bad json' }); }

      if (msg.action === 'events.push') {
        state.pushes++;
        for (const e of msg.events || []) {
          if (!e.eid) return send(400, { error: 'event without eid' });
          if (seen.has(e.eid)) continue;
          seen.add(e.eid);
          events.push(Object.assign({}, e, { seq: events.length + 1 }));
        }
        return send(200, { seq: events.length });
      }
      if (msg.action === 'events.pull') {
        state.pulls++;
        const since = Number(msg.since) || 0;
        return send(200, { events: events.filter(e => e.seq > since).slice(0, 5000), seq: events.length });
      }
      return send(400, { error: 'unknown action ' + msg.action });
    });
  });

  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/`;
  return {
    url, events, state, server,
    stop: () => new Promise(r => server.close(r)),
    push: list => {
      for (const e of list) {
        if (seen.has(e.eid)) continue;
        seen.add(e.eid);
        events.push(Object.assign({}, e, { seq: events.length + 1 }));
      }
    },
    replay: () => { const s = W.empty(); for (const e of events) W.reduce(s, e); return s; },
  };
}

// ---------------------------------------------------------------- one sandboxed world per test

let worldN = 0;

async function world(overrides = {}) {
  const dir = path.join(ROOT, 'w' + (++worldN));
  const home = path.join(dir, 'home');
  const workdir = path.join(dir, 'projects');
  const outside = path.join(dir, 'outside');
  const bin = path.join(dir, 'bin');
  for (const d of [home, workdir, outside, bin]) fs.mkdirSync(d, { recursive: true });
  for (const [name, src] of Object.entries(AGENT_SCRIPTS)) fs.writeFileSync(path.join(bin, name), src);

  const key = 'k_' + Math.random().toString(36).slice(2) + 'SECRETKEY';
  const stub = await startStub(key);

  const script = n => path.join(bin, n);
  const config = Object.assign({
    url: stub.url,
    key,
    device: 'testdev',
    agents: {
      echo: { cmd: [NODE, script('echo.mjs'), '{prompt}'] },
      sleepy: { cmd: [NODE, script('sleep.mjs'), '1500'] },
      broken: { cmd: [NODE, script('fail.mjs')] },
      poster: { cmd: [NODE, script('poster.mjs')] },
      gate: { cmd: [NODE, script('gate.mjs')] },
    },
    dirs: { default: workdir },
    maxConcurrent: 1,
    timeoutMinutes: 60,
  }, overrides);
  if (overrides.agents) config.agents = Object.assign({}, config.agents, overrides.agents);
  if (overrides.dirs) config.dirs = overrides.dirs;

  const configPath = path.join(home, '.atlas-agent.json');
  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));
  if (!WIN) fs.chmodSync(configPath, 0o600);

  const marker = path.join(dir, 'marker.txt');
  const gate = path.join(dir, 'gate.open');

  const children = [];
  const runner = (args = ['--once'], env = {}) => {
    const child = spawn(NODE, [RUNNER, '--config', configPath].concat(args), {
      env: Object.assign({}, process.env, {
        HOME: home, USERPROFILE: home,
        ATLAS_AGENT_CONFIG: configPath,
        ATLAS_RUNNER_POLL_MS: '120',
        ATLAS_RUNNER_PING_MS: '60000',
        ATLAS_RUNNER_TAIL_MS: '200',
        ATLAS_RUNNER_BACKOFF_MS: '250',
        ATLAS_RUNNER_BACKOFF_MAX_MS: '500',
        ATLAS_RUNNER_KILL_GRACE_MS: '1500',
        MARKER: marker, GATE: gate,
      }, env),
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = { stdout: '', stderr: '', code: null };
    child.stdout.on('data', d => { out.stdout += d; });
    child.stderr.on('data', d => { out.stderr += d; });
    const done = new Promise(r => child.on('close', c => { out.code = c; r(out); }));
    const rec = { child, out, done, stop: () => { try { child.kill('SIGTERM'); } catch {} return done; } };
    children.push(rec);
    return rec;
  };

  let runN = 0;
  const queueRun = (patch = {}) => {
    const id = 'r_' + (++runN) + '_' + Math.random().toString(36).slice(2, 6);
    stub.push([{
      eid: 'e_' + id, t: Date.now(), by: 'me', ev: 'run.put', id,
      patch: Object.assign({ to: 'echo@testdev', prompt: 'do the thing', status: 'queued' }, patch),
    }]);
    return id;
  };

  return {
    dir, home, workdir, outside, bin, configPath, config, key, marker, gate, stub,
    runner, queueRun, script,
    runOf: id => stub.replay().runs[id],
    markerLines: () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8').trim().split('\n').filter(Boolean) : []),
    cleanup: async () => {
      for (const c of children) { try { c.child.kill('SIGKILL'); } catch {} }
      await stub.stop();
    },
  };
}

// ---------------------------------------------------------------- tests

test('pings every configured agent with runner:true, and never prints the key', async () => {
  const w = await world();
  const r = w.runner(['--once', '--verbose']);
  await r.done;

  const pings = w.stub.events.filter(e => e.ev === 'agent.ping');
  const names = pings.map(p => p.agent).sort();
  eq(JSON.stringify(names), JSON.stringify(['broken@testdev', 'echo@testdev', 'gate@testdev', 'poster@testdev', 'sleepy@testdev']),
     'every configured agent should be offered as <name>@<device>');
  ok(pings.every(p => p.runner === true), 'every ping should carry runner:true');
  ok(pings.every(p => p.doing === 'idle'), 'an idle runner should say idle');
  eq(W.sel.summonable(w.stub.replay()).length, 5, 'sel.summonable should list all five');

  ok(!(r.out.stdout + r.out.stderr).includes(w.key), 'the workspace key must never appear in the runner output');
  await w.cleanup();
});

test('runs a queued run with the right cwd and env, and the prompt as ONE argv element', async () => {
  const w = await world();
  const NASTY = [
    'say "hello" and \'goodbye\'',
    'inject $(touch /tmp/atlas-pwned) `whoami` ${HOME} %PATH%',
    'then ; rm -rf / --no-preserve-root && echo done | cat > /dev/null',
    'trailing backslash \\ and a pipe |',
  ].join('\n');

  const id = w.queueRun({ prompt: NASTY, to: 'echo@testdev' });
  await w.runner().done;

  const run = w.runOf(id);
  eq(run.status, 'done', 'the run should have finished');
  eq(run.exit, 0, 'exit code should be recorded');
  ok(run.startedAt && run.endedAt, 'startedAt and endedAt should be recorded');
  eq(run.device, 'testdev', 'the run should be stamped with the device');

  const payload = JSON.parse(run.tail.slice(run.tail.indexOf('{'), run.tail.lastIndexOf('}') + 1));
  eq(payload.argv.length, 1, 'the whole prompt must arrive as exactly one argv element');
  ok(payload.argv[0].endsWith(NASTY), 'the prompt must arrive byte-for-byte, metacharacters and all');
  has(payload.argv[0], 'summoned through Atlas by me as echo@testdev', 'the preamble should name the summoner and the agent');
  has(payload.argv[0], 'atlas_checkin', 'the preamble should tell the agent to check in');
  ok(!fs.existsSync('/tmp/atlas-pwned'), 'nothing in the prompt may be executed');

  eq(payload.cwd, fs.realpathSync(w.workdir), 'cwd should be the allowed directory, fully resolved');
  eq(payload.env.ATLAS_AGENT, 'echo@testdev', 'ATLAS_AGENT should be <name>@<device>');
  eq(payload.env.ATLAS_RUN_ID, id, 'ATLAS_RUN_ID should be the run id');
  eq(payload.env.ATLAS_URL, w.stub.url, 'ATLAS_URL should be passed through');
  eq(payload.env.ATLAS_KEY, w.key, 'ATLAS_KEY should be passed through so the child can use the MCP tools');

  ok(!run.tail.includes('['), 'the tail must be stripped of ANSI escapes');
  has(run.tail, 'starting', 'the tail should still contain the text inside those escapes');
  ok(run.tail.length <= 2048 + 1, 'the tail must be at most 2 KB');
  await w.cleanup();
});

test('a task and project put the run in the right directory and the right preamble', async () => {
  const w = await world();
  const proj = path.join(w.dir, 'sitework');
  fs.mkdirSync(proj);
  w.config.dirs = { default: w.workdir, Website: proj };
  fs.writeFileSync(w.configPath, JSON.stringify(w.config, null, 2));
  if (!WIN) fs.chmodSync(w.configPath, 0o600);

  w.stub.push([
    { eid: 'e_p1', t: Date.now(), by: 'me', ev: 'project.put', id: 'p_1', patch: { name: 'Website', status: 'active' } },
    { eid: 'e_t1', t: Date.now(), by: 'me', ev: 'task.put', id: 't_1', patch: { title: 'Fix the nav', projectId: 'p_1', status: 'todo' } },
  ]);
  const id = w.queueRun({ to: 'echo@testdev', taskId: 't_1', projectId: 'p_1', prompt: 'go' });
  await w.runner().done;

  const run = w.runOf(id);
  eq(run.status, 'done', 'the run should have finished');
  const payload = JSON.parse(run.tail.slice(run.tail.indexOf('{'), run.tail.lastIndexOf('}') + 1));
  eq(payload.cwd, fs.realpathSync(proj), 'dirs["<project name>"] should win over dirs.default');
  has(payload.argv[0], 'Task: "Fix the nav" (t_1) in project "Website"', 'the preamble should carry the task and project');
  await w.cleanup();
});

test('a non-zero exit is recorded as failed, with the output', async () => {
  const w = await world();
  const id = w.queueRun({ to: 'broken@testdev' });
  await w.runner().done;

  const run = w.runOf(id);
  eq(run.status, 'failed', 'a non-zero exit is a failure');
  eq(run.exit, 3, 'the exit code should be recorded');
  has(run.tail, 'and then could not finish', 'stderr belongs in the tail too');
  await w.cleanup();
});

test('the runner posts a result when the agent stayed silent', async () => {
  const w = await world();
  const id = w.queueRun({ to: 'broken@testdev' });
  await w.runner().done;

  const msgs = Object.values(w.stub.replay().messages);
  eq(msgs.length, 1, 'exactly one message should have been posted');
  eq(msgs[0].kind, 'result', 'it should be a result');
  eq(msgs[0].by, 'broken@testdev', 'posted on the agent\'s behalf, under its name');
  eq(msgs[0].channel, 'general', 'no project means the general channel');
  eq(msgs[0].to, 'me', 'it should be addressed back at whoever summoned it');
  has(msgs[0].text, 'exit 3', 'the result should say how it ended');
  has(msgs[0].text, 'and then could not finish', 'the result should carry the tail');
  has(msgs[0].text, id, 'the result should name the run');
  await w.cleanup();
});

test('the runner stays quiet when the agent posted its own result', async () => {
  const w = await world();
  const id = w.queueRun({ to: 'poster@testdev' });
  await w.runner().done;

  const msgs = Object.values(w.stub.replay().messages);
  eq(msgs.length, 1, 'the agent\'s own message should be the only one');
  eq(msgs[0].text, 'I posted this myself.', 'the runner must not add a second result');
  eq(w.runOf(id).status, 'done', 'the run still finishes normally');
  await w.cleanup();
});

test('a cwd outside the allowed directories is refused — plainly, and by symlink or ..', async () => {
  const w = await world();
  fs.writeFileSync(path.join(w.outside, 'secret.txt'), 'no');

  const cases = { plain: w.outside, dotdot: path.join(w.workdir, '..', 'outside') };
  if (!WIN) {
    const link = path.join(w.workdir, 'escape');
    fs.symlinkSync(w.outside, link, 'dir');
    cases.symlink = link;
  }

  const ids = {};
  for (const [name, cwd] of Object.entries(cases)) ids[name] = w.queueRun({ to: 'echo@testdev', cwd });

  // maxConcurrent is 1 and --once claims one cycle's worth, so give each its own runner.
  for (const name of Object.keys(cases)) await w.runner().done;

  for (const [name, id] of Object.entries(ids)) {
    const run = w.runOf(id);
    eq(run.status, 'failed', `the ${name} escape should fail the run`);
    has(run.tail, 'not inside any directory listed in dirs', `the ${name} escape should say why`);
  }
  ok(w.markerLines().length === 0, 'no agent should have been started at all');
  await w.cleanup();
});

test('an expired run is left alone', async () => {
  const w = await world();
  const expired = w.queueRun({ to: 'echo@testdev', expires: Date.now() - 1000 });
  const live = w.queueRun({ to: 'echo@testdev', expires: Date.now() + 3600000 });
  await w.runner().done;

  eq(w.runOf(expired).status, 'queued', 'an expired run must never be started');
  eq(w.runOf(live).status, 'done', 'an unexpired one still runs');
  eq(w.markerLines().length, 1, 'exactly one agent should have been started');
  await w.cleanup();
});

test('two runners racing for one run: exactly one executes it', async () => {
  const w = await world();
  const id = w.queueRun({ to: 'echo@testdev' });

  const a = w.runner();
  const b = w.runner();
  await Promise.all([a.done, b.done]);

  eq(w.markerLines().filter(l => l.includes(id)).length, 1, 'the agent must have been started exactly once');
  eq(w.runOf(id).status, 'done', 'and the run finishes');
  const claims = w.stub.events.filter(e => e.ev === 'run.put' && e.id === id && e.patch && e.patch.status === 'running');
  ok(claims.length >= 1, 'at least one claim should have been pushed');
  await w.cleanup();
});

test('maxConcurrent is respected across the device', async () => {
  const w = await world({ maxConcurrent: 1 });
  const a = w.queueRun({ to: 'sleepy@testdev' });
  const b = w.queueRun({ to: 'sleepy@testdev' });

  const r = w.runner([]);   // keep going, so it picks the second one up after the first
  await until('both runs to finish', () => {
    const s = w.stub.replay();
    return s.runs[a] && s.runs[b] && s.runs[a].status === 'done' && s.runs[b].status === 'done';
  }, 30000);
  await r.stop();

  const lines = w.markerLines();
  eq(lines.length, 4, 'both agents should have started and ended');
  for (let i = 0; i < lines.length; i += 2) {
    ok(lines[i].startsWith('start'), `line ${i} should be a start, got "${lines[i]}"`);
    ok(lines[i + 1].startsWith('end'), `line ${i + 1} should be an end, got "${lines[i + 1]}" — the runs overlapped`);
    eq(lines[i].split(' ')[1], lines[i + 1].split(' ')[1], 'a run must end before the next one starts');
  }
  await w.cleanup();
});

test('a run cancelled by someone else is terminated', async () => {
  const w = await world();
  const id = w.queueRun({ to: 'sleepy@testdev' });
  const r = w.runner([]);

  await until('the run to start', () => (w.runOf(id) || {}).status === 'running');
  await until('the agent to be alive', () => w.markerLines().some(l => l === 'start ' + id));

  w.stub.push([{ eid: 'e_cancel', t: Date.now(), by: 'me', ev: 'run.put', id, patch: { status: 'cancelled' } }]);
  await until('the run to end', () => (w.runOf(id) || {}).endedAt);
  await r.stop();

  const run = w.runOf(id);
  eq(run.status, 'cancelled', 'the cancellation must stand');
  has(run.tail, '[atlas-runner] cancelled', 'the tail should record why it stopped');
  ok(!w.markerLines().includes('end ' + id), 'the agent must have been killed before it finished');
  await w.cleanup();
});

test('a run that overruns its timeout is terminated', async () => {
  const w = await world({ timeoutMinutes: 0.02 });   // 1.2s, against a 1.5s sleep
  const id = w.queueRun({ to: 'sleepy@testdev' });
  const r = w.runner([]);

  await until('the run to end', () => (w.runOf(id) || {}).endedAt, 30000);
  await r.stop();

  const run = w.runOf(id);
  eq(run.status, 'failed', 'a timeout is a failure');
  has(run.tail, 'timed out after 0.02 minute(s)', 'the tail should say it timed out');
  ok(!w.markerLines().includes('end ' + id), 'the agent must not have been allowed to finish');
  await w.cleanup();
});

test('on restart, a run this device left running is marked failed', async () => {
  const w = await world();
  const id = 'r_orphan';
  w.stub.push([{
    eid: 'e_orphan', t: Date.now(), by: 'me', ev: 'run.put', id,
    patch: { to: 'echo@testdev', prompt: 'x', status: 'running', device: 'testdev', startedAt: Date.now() - 60000, tail: 'half a thought' },
  }, {
    eid: 'e_elsewhere', t: Date.now(), by: 'me', ev: 'run.put', id: 'r_elsewhere',
    patch: { to: 'echo@other', prompt: 'x', status: 'running', device: 'other', startedAt: Date.now() - 60000 },
  }]);

  await w.runner().done;

  const run = w.runOf(id);
  eq(run.status, 'failed', 'an orphaned run of this device must be closed out');
  has(run.tail, '[atlas-runner] runner restarted', 'and must say why');
  has(run.tail, 'half a thought', 'without throwing away what it had already said');
  eq(w.stub.replay().runs.r_elsewhere.status, 'running', 'another device\'s run is none of our business');
  await w.cleanup();
});

test('a network outage mid-run still delivers the result once it recovers', async () => {
  const w = await world();
  const id = w.queueRun({ to: 'gate@testdev' });
  const r = w.runner([]);

  await until('the run to start', () => (w.runOf(id) || {}).status === 'running');

  w.stub.state.outage = true;                 // the network drops while the agent is working
  await sleep(300);
  fs.writeFileSync(w.gate, 'open');           // the agent finishes, into the void
  await sleep(1200);
  ok(!(w.runOf(id) || {}).endedAt, 'nothing can have been delivered during the outage');
  w.stub.state.outage = false;

  await until('the result to arrive', () => (w.runOf(id) || {}).status === 'done', 30000);
  await until('the message to arrive', () => Object.values(w.stub.replay().messages).length === 1, 30000);
  await r.stop();

  const run = w.runOf(id);
  eq(run.exit, 0, 'the exit code survived the outage');
  has(run.tail, 'gate opened', 'so did the output');

  const eids = w.stub.events.map(e => e.eid);
  eq(new Set(eids).size, eids.length, 'retries must not duplicate events — eid makes a push idempotent');
  await w.cleanup();
});

test('a group-readable config is refused', async () => {
  if (WIN) return 'skipped on Windows (no POSIX mode bits)';
  const w = await world();
  fs.chmodSync(w.configPath, 0o644);
  const r = w.runner(['--check']);
  await r.done;

  eq(r.out.code, 1, 'the runner must refuse to start');
  has(r.out.stderr, 'chmod 600', 'and must say exactly how to fix it');
  ok(!r.out.stderr.includes(w.key), 'even that refusal must not print the key');
  await w.cleanup();
});

test('a broken config is refused loudly, without leaking the key', async () => {
  const w = await world();
  fs.writeFileSync(w.configPath, JSON.stringify({ url: 'not-a-url', key: 'k', agents: {}, dirs: {} }));
  if (!WIN) fs.chmodSync(w.configPath, 0o600);
  const r = w.runner([]);
  await r.done;

  eq(r.out.code, 1, 'it must not start');
  for (const complaint of ['url must be an http(s) URL', 'device must be a non-empty string', 'agents must be an object', 'dirs must be an object']) {
    has(r.out.stderr, complaint, 'the refusal should name every problem at once');
  }
  await w.cleanup();
});

test('--check validates the config, the commands and the connection', async () => {
  const w = await world();
  w.queueRun({ to: 'echo@testdev' });
  const r = w.runner(['--check']);
  await r.done;

  eq(r.out.code, 0, '--check should succeed on a good config');
  has(r.out.stdout, 'echo@testdev', 'it should list what it offers');
  has(r.out.stdout, 'queued for this device: 1', 'it should say what is waiting');
  has(r.out.stdout, 'never printed, never logged', 'it should confirm the key stays put');
  ok(!r.out.stdout.includes(w.key), '--check must not print the key');
  eq(w.markerLines().length, 0, '--check must not start anything');

  const bad = await world({ agents: { ghost: { cmd: ['definitely-not-installed-xyz', '{prompt}'] } } });
  const r2 = bad.runner(['--check']);
  await r2.done;
  eq(r2.out.code, 1, '--check should fail when a command is missing');
  has(r2.out.stdout, 'NOT FOUND', 'and should say which one');
  await bad.cleanup();
  await w.cleanup();
});

test('a run for an agent this device does not offer is ignored', async () => {
  const w = await world();
  const mine = w.queueRun({ to: 'echo@testdev' });
  const theirs = w.queueRun({ to: 'echo@someone-else' });
  await w.runner().done;

  eq(w.runOf(mine).status, 'done', 'our run runs');
  eq(w.runOf(theirs).status, 'queued', 'another device\'s run is left where it is');
  await w.cleanup();
});

test('SIGTERM terminates children and marks their runs failed', async () => {
  const w = await world();
  const id = w.queueRun({ to: 'sleepy@testdev' });
  const r = w.runner([]);

  await until('the run to start', () => (w.runOf(id) || {}).status === 'running');
  await r.stop();

  await until('the run to be closed out', () => (w.runOf(id) || {}).status === 'failed');
  const run = w.runOf(id);
  has(run.tail, '[atlas-runner] runner stopped', 'the tail should say the runner stopped');
  ok(!w.markerLines().includes('end ' + id), 'the child must have been terminated');
  eq(Object.values(w.stub.replay().messages).length, 0, 'a shutdown is not a result worth posting');
  await w.cleanup();
});

test('a prompt with no {prompt} in the command goes to stdin', async () => {
  const w = await world();
  const script = path.join(w.bin, 'stdin.mjs');
  fs.writeFileSync(script, `
    let s = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => { s += c; });
    process.stdin.on('end', () => { console.log(JSON.stringify({ stdin: s, argv: process.argv.slice(2) })); process.exit(0); });
  `);
  w.config.agents.quiet = { cmd: [NODE, script, '--flag'] };
  fs.writeFileSync(w.configPath, JSON.stringify(w.config, null, 2));
  if (!WIN) fs.chmodSync(w.configPath, 0o600);

  const id = w.queueRun({ to: 'quiet@testdev', prompt: 'read me from stdin' });
  await w.runner().done;

  const run = w.runOf(id);
  eq(run.status, 'done', 'the run should finish');
  const payload = JSON.parse(run.tail.slice(run.tail.indexOf('{'), run.tail.lastIndexOf('}') + 1));
  eq(JSON.stringify(payload.argv), JSON.stringify(['--flag']), 'argv should be untouched');
  ok(payload.stdin.endsWith('read me from stdin'), 'the prompt should have arrived on stdin');
  has(payload.stdin, 'summoned through Atlas', 'preamble included');
  await w.cleanup();
});

test('progress tails are pushed while a run is still going', async () => {
  const w = await world();
  const id = w.queueRun({ to: 'gate@testdev' });
  const r = w.runner([]);

  await until('an interim tail', () => w.stub.events.some(e =>
    e.ev === 'run.put' && e.id === id && e.patch && e.patch.tail && !e.patch.status && !e.patch.endedAt));
  const early = w.runOf(id);
  eq(early.status, 'running', 'the tail arrives while the run is still running');
  has(early.tail, 'waiting at the gate', 'and carries what the agent has said so far');

  fs.writeFileSync(w.gate, 'open');
  await until('the run to finish', () => (w.runOf(id) || {}).status === 'done');
  await r.stop();
  await w.cleanup();
});

// ---------------------------------------------------------------- run them

const only = process.argv.slice(2).filter(a => !a.startsWith('-'));

(async () => {
  ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'atlas-runner-test-'));
  let pass = 0, failed = 0, skipped = 0;
  const started = Date.now();
  process.stdout.write(`atlas-runner tests  (sandbox ${ROOT})\n\n`);

  for (const t of tests) {
    if (only.length && !only.some(o => t.name.includes(o))) continue;
    const t0 = Date.now();
    try {
      const note = await t.fn();
      const ms = Date.now() - t0;
      if (typeof note === 'string') { skipped++; process.stdout.write(`  ~  ${t.name} — ${note}\n`); }
      else { pass++; process.stdout.write(`  ✓  ${t.name}  (${ms}ms)\n`); }
    } catch (e) {
      failed++;
      process.stdout.write(`  ✗  ${t.name}\n     ${String(e.message).split('\n').join('\n     ')}\n`);
    }
  }

  process.stdout.write(`\n${pass} passed, ${failed} failed${skipped ? `, ${skipped} skipped` : ''}  (${((Date.now() - started) / 1000).toFixed(1)}s)\n`);
  if (!failed) { try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch {} }
  else process.stdout.write(`sandbox kept at ${ROOT}\n`);
  process.exit(failed ? 1 : 0);
})();

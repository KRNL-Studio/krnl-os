#!/usr/bin/env node
/* Atlas runner — the device half of "Run with ▸ codex@rog".
 *
 * One file, no dependencies, one process per device, started at login. It
 * watches the shared workspace log for `run` events addressed to the agents
 * this device offers and starts the matching headless CLI, so a task can summon
 * an agent onto a machine where nothing was running.
 *
 * It executes commands on Rohit's machines on the strength of a network event
 * log, so the whole file is written around four rules:
 *
 *   1. The command line comes from the local config, never from the event. The
 *      event supplies a prompt, and a prompt is data: it is substituted as one
 *      argv element, or written to the child's stdin. There is no shell, ever
 *      (`shell: false`), so quotes, `$(…)`, backticks, newlines and `; rm -rf`
 *      in a prompt are just characters.
 *   2. The working directory must resolve — after `fs.realpath`, so symlinks
 *      and `..` cannot smuggle — inside a directory the owner listed in `dirs`.
 *      Anything else fails the run loudly. There is never a silent fallback.
 *   3. The workspace key is never logged, never printed, never in an error. It
 *      goes two places only: the `x-atlas-owner` header, and the child's env.
 *   4. Only events pushed with the workspace key exist at all, so "who may
 *      summon" is answered by the edge function, not here. Share-link
 *      collaborators cannot create runs.
 *
 * What a summoned agent may then do on the device is exactly the command line
 * in that device's config. The runner adds no permission flags of its own.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';

// ---------------------------------------------------------------- output
//
// Three voices: `say` is the answer to a command (--check), `warn` is trouble
// worth waking up for, `log` is the running commentary behind --verbose. None
// of them can be handed the key: everything that formats an error goes through
// `safe`, which refuses to let it through even if a future edit passes it in.

let VERBOSE = false;
let KEY = '';

const safe = s => (KEY && String(s).includes(KEY) ? String(s).split(KEY).join('«key»') : String(s));
const stamp = () => new Date().toISOString().slice(11, 19);
const say = (...a) => process.stdout.write(a.map(safe).join(' ') + '\n');
const warn = (...a) => process.stderr.write(stamp() + ' ' + a.map(safe).join(' ') + '\n');
const log = (...a) => { if (VERBOSE) process.stderr.write(stamp() + ' · ' + a.map(safe).join(' ') + '\n'); };

function die(msg) {
  process.stderr.write('atlas-runner: ' + safe(msg) + '\n');
  process.exit(1);
}

// ---------------------------------------------------------------- work-core
//
// work-core.js is the app's reducer and the only thing that turns events into
// state; the runner, the app and the MCP server must all agree or they are not
// looking at the same workspace. It is a classic script that assigns
// globalThis.WorkCore and also sets module.exports, so `require` is the
// reliable way in — a bare `import` of a non-module file is not.

const W = (() => {
  const require = createRequire(import.meta.url);
  const tried = [];
  for (const rel of ['./work-core.js', '../web/work-core.js', '../mcp/work-core.js']) {
    const p = path.resolve(HERE, rel);
    tried.push(p);
    if (!fs.existsSync(p)) continue;
    try {
      const m = require(p);
      const core = m && typeof m.reduce === 'function' ? m : globalThis.WorkCore;
      if (core && typeof core.reduce === 'function') return core;
      die(`${p} did not define WorkCore.`);
    } catch (e) {
      die(`${p} could not be loaded: ${e.message}`);
    }
  }
  die(`cannot find work-core.js (looked for ${tried.join(', ')}). install.sh copies it next to this file.`);
})();

// ---------------------------------------------------------------- cli

function parseArgv(argv) {
  const out = { flags: new Set(), opts: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { out.flags.add(a); continue; }
    const eq = a.indexOf('=');
    if (eq > 0) { out.opts[a.slice(2, eq)] = a.slice(eq + 1); continue; }
    const name = a.slice(2);
    if (name === 'config' && argv[i + 1] && !argv[i + 1].startsWith('--')) { out.opts.config = argv[++i]; continue; }
    out.flags.add(name);
  }
  return out;
}

const ARGS = parseArgv(process.argv.slice(2));
VERBOSE = ARGS.flags.has('verbose');
const ONCE = ARGS.flags.has('once');
const CHECK = ARGS.flags.has('check');

if (ARGS.flags.has('help') || ARGS.flags.has('h')) {
  say([
    'atlas-runner — start this device\'s CLI agents when Atlas asks.',
    '',
    '  atlas-runner.mjs              run forever (this is what install.sh starts)',
    '  atlas-runner.mjs --once       one poll cycle, then wait out any run it started, then exit',
    '  atlas-runner.mjs --check      validate the config and the connection, print what it offers',
    '  atlas-runner.mjs --verbose    narrate to stderr',
    '  atlas-runner.mjs --config P   use config P instead of ~/.atlas-agent.json ($ATLAS_AGENT_CONFIG)',
  ].join('\n'));
  process.exit(0);
}

/* Poll, backoff and tail cadences are fixed policy, not preferences — the
 * workspace would feel different on every device otherwise. They are readable
 * from the environment only so the test suite (and an impatient debugger) does
 * not have to sit through them. */
const ms = (name, dflt) => { const n = Number(process.env[name]); return Number.isFinite(n) && n > 0 ? n : dflt; };
const POLL_MS = ms('ATLAS_RUNNER_POLL_MS', 5000);
const PING_MS = ms('ATLAS_RUNNER_PING_MS', 60000);
const TAIL_MS = ms('ATLAS_RUNNER_TAIL_MS', 20000);
const BACKOFF_MIN = ms('ATLAS_RUNNER_BACKOFF_MS', 5000);
const BACKOFF_MAX = Math.max(BACKOFF_MIN, ms('ATLAS_RUNNER_BACKOFF_MAX_MS', 60000));
const KILL_GRACE_MS = ms('ATLAS_RUNNER_KILL_GRACE_MS', 10000);

const DAY = 86400000;
const TAIL_BYTES = 2048;        // what the app shows
const RING_BYTES = 32768;       // what we keep so the tail survives ANSI stripping

// ---------------------------------------------------------------- config

const CONFIG_PATH = path.resolve(
  ARGS.opts.config || process.env.ATLAS_AGENT_CONFIG || path.join(os.homedir(), '.atlas-agent.json'));

const TEMPLATE = JSON.stringify({
  url: 'https://<project>.supabase.co/functions/v1/atlas-share',
  key: '<the workspace key>',
  device: os.hostname().split('.')[0].toLowerCase() || 'device',
  agents: {
    'claude-code': { cmd: ['claude', '-p', '{prompt}'] },
    codex: { cmd: ['codex', 'exec', '{prompt}'] },
  },
  dirs: { default: '~' },
  maxConcurrent: 1,
  timeoutMinutes: 60,
}, null, 2);

function loadConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') {
      die(`no config at ${CONFIG_PATH}. Write one (chmod 600) — here is the shape:\n\n${TEMPLATE}\n`);
    }
    die(`cannot read ${CONFIG_PATH}: ${e.code || e.message}`);
  }

  /* The file holds the workspace key, which is the whole workspace. A key
   * another local account can read is a key you no longer control, so this is a
   * refusal and not a warning. Windows has no mode bits worth reading here. */
  if (!WIN) {
    const mode = fs.statSync(CONFIG_PATH).mode & 0o777;
    if (mode & 0o077) {
      die(`${CONFIG_PATH} is mode ${mode.toString(8)} — it holds the workspace key and other accounts on this ` +
          `machine can read it. Run: chmod 600 ${CONFIG_PATH}`);
    }
  }

  let cfg;
  try { cfg = JSON.parse(raw); } catch (e) { die(`${CONFIG_PATH} is not valid JSON: ${e.message}`); }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) die(`${CONFIG_PATH} must contain a JSON object.`);

  const bad = [];
  const str = (v, what) => {
    if (typeof v !== 'string' || !v.trim()) { bad.push(`${what} must be a non-empty string`); return ''; }
    return v.trim();
  };

  const url = str(cfg.url, 'url');
  if (url && !/^https?:\/\//i.test(url)) bad.push('url must be an http(s) URL — it is the endpoint of the atlas-share function');
  const key = str(cfg.key, 'key');
  const device = str(cfg.device, 'device');
  if (device && /[\s@]/.test(device)) bad.push(`device must have no spaces or "@" (got "${device}") — agents are named <agent>@<device>`);

  const agents = {};
  if (!cfg.agents || typeof cfg.agents !== 'object' || Array.isArray(cfg.agents) || !Object.keys(cfg.agents).length) {
    bad.push('agents must be an object with at least one entry, e.g. {"codex":{"cmd":["codex","exec","{prompt}"]}}');
  } else {
    for (const [name, a] of Object.entries(cfg.agents)) {
      if (/[\s@]/.test(name)) { bad.push(`agent name "${name}" must have no spaces or "@"`); continue; }
      const cmd = a && a.cmd;
      if (!Array.isArray(cmd) || !cmd.length || cmd.some(x => typeof x !== 'string' || !x.length)) {
        bad.push(`agents["${name}"].cmd must be a non-empty array of strings, e.g. ["codex","exec","{prompt}"]`);
        continue;
      }
      agents[name] = { name, cmd: cmd.slice() };
    }
  }

  const dirs = {};
  if (!cfg.dirs || typeof cfg.dirs !== 'object' || Array.isArray(cfg.dirs) || !Object.keys(cfg.dirs).length) {
    bad.push('dirs must be an object with at least one entry, e.g. {"default":"~"} — it is the list of directories a run may work in');
  } else {
    for (const [k, v] of Object.entries(cfg.dirs)) {
      if (typeof v !== 'string' || !v.trim()) { bad.push(`dirs["${k}"] must be a path`); continue; }
      dirs[k] = v.trim();
    }
  }

  const maxConcurrent = cfg.maxConcurrent === undefined ? 1 : Number(cfg.maxConcurrent);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) bad.push('maxConcurrent must be a whole number ≥ 1');
  const timeoutMinutes = cfg.timeoutMinutes === undefined ? 60 : Number(cfg.timeoutMinutes);
  if (!Number.isFinite(timeoutMinutes) || timeoutMinutes <= 0) bad.push('timeoutMinutes must be a positive number');

  if (bad.length) die(`${CONFIG_PATH} is not usable:\n  - ${bad.join('\n  - ')}\n\nThe shape is:\n\n${TEMPLATE}\n`);
  return { url, key, device, agents, dirs, maxConcurrent, timeoutMinutes };
}

const cfg = loadConfig();
KEY = cfg.key;
const AGENT_NAMES = Object.fromEntries(Object.keys(cfg.agents).map(n => [`${n}@${cfg.device}`, n]));
const MINE = Object.keys(AGENT_NAMES);

// ---------------------------------------------------------------- transport
//
// Same two actions the app and the MCP server use. `seq` is the server's order
// and the only true one; `eid` makes a push idempotent, so a retry after a
// timeout can never double-file a run or post a result twice.

async function api(action, body) {
  let res;
  try {
    res = await fetch(cfg.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-atlas-owner': cfg.key },
      body: JSON.stringify(Object.assign({ action }, body)),
    });
  } catch (e) {
    throw new Error(`cannot reach the workspace at ${cfg.url} (${e.message})`);
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* an error page is not JSON */ }
  if (!res.ok) {
    const why = res.status === 401
      ? 'the workspace key was rejected — check "key" in ' + CONFIG_PATH
      : (data && data.error) || text.slice(0, 200);
    throw new Error(`workspace ${action} failed (${res.status}): ${why}`);
  }
  return data || {};
}

/* Everything the workspace has told us, plus everything we have told it. State
 * is the replay; nothing is ever mutated in place. `byEid` exists so that when
 * an event we pushed comes back from a pull we learn its `seq` rather than
 * applying it twice — and the claim protocol needs that seq. */
const store = { events: [], byEid: new Map(), seq: 0, pending: [] };

async function pull() {
  for (let i = 0; i < 500; i++) {
    const before = store.seq;
    const r = await api('events.pull', { since: store.seq });
    const batch = (r.events || []).slice().sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
    if (!batch.length) break;
    for (const e of batch) {
      store.seq = Math.max(store.seq, Number(e.seq) || 0);
      const mine = e.eid && store.byEid.get(e.eid);
      if (mine) { mine.seq = Number(e.seq) || mine.seq; continue; }
      if (e.eid) store.byEid.set(e.eid, e);
      store.events.push(e);
    }
    if (store.seq <= before) break;                       // a server that never advances
  }
}

/** Queue events for the shared log and try to send. A send that fails leaves
 *  them queued: a finished run's result is never dropped because the network
 *  blinked, it just arrives late. The local copy is applied immediately so this
 *  process sees its own writes while they are still in flight. */
function push(events) {
  for (const e of [].concat(events)) {
    if (!e.eid) e.eid = W.id('e');
    store.pending.push(e);
    store.byEid.set(e.eid, e);
    store.events.push(e);
  }
}

async function flush() {
  while (store.pending.length) {
    const batch = store.pending.slice(0, 500);
    await api('events.push', { events: batch });
    store.pending.splice(0, batch.length);
  }
}

function stateNow() {
  const s = W.empty();
  for (const e of store.events) W.reduce(s, e);
  return s;
}

const put = (by, kind, id, patch) => W.event(by, kind + '.put', { id, patch });

// ---------------------------------------------------------------- output capture

const ANSI_OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ANSI_CSI = /\u001b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_2 = /\u001b[@-Z\\-_]/g;

function stripAnsi(s) {
  return String(s).replace(ANSI_OSC, '').replace(ANSI_CSI, '').replace(ANSI_2, '').replace(/\r(?!\n)/g, '\n');
}

/** The last ≤2 KB of what the agent said, readable in a task row. */
function tailOf(ring) {
  const clean = stripAnsi(ring).replace(/\u0000/g, '').trimEnd();
  return clean.length > TAIL_BYTES ? '…' + clean.slice(-TAIL_BYTES) : clean;
}

// ---------------------------------------------------------------- where a run may work
//
// `dirs` is the whole permission model for the filesystem, so containment is
// checked against real paths on both sides: a symlink inside an allowed
// directory that points at /etc, or a `..` that climbs out, both resolve to
// somewhere that is simply not under an allowed root.

const expandHome = p => (p === '~' || p.startsWith('~/') || (WIN && p.startsWith('~\\'))
  ? path.join(os.homedir(), p.slice(1)) : p);

const norm = p => (WIN ? p.toLowerCase() : p);
const contains = (root, p) => norm(p) === norm(root) || norm(p).startsWith(norm(root.endsWith(path.sep) ? root : root + path.sep));

async function realRoots() {
  const out = [];
  for (const [name, raw] of Object.entries(cfg.dirs)) {
    const want = path.resolve(expandHome(raw));
    try { out.push({ name, want, real: await fs.promises.realpath(want) }); }
    catch { log(`dirs["${name}"] → ${want} does not exist; skipping it`); }
  }
  return out;
}

/** Explicit run.cwd, else the project's directory, else dirs.default — then
 *  realpath, then proof that it is inside one of the configured directories.
 *  Never a silent fallback: an unusable cwd fails the run and says why. */
async function resolveCwd(run, state) {
  let source = 'the run';
  let raw = typeof run.cwd === 'string' && run.cwd.trim() ? run.cwd.trim() : '';
  if (!raw) {
    const project = run.projectId && state.projects[run.projectId];
    if (project) {
      if (cfg.dirs[project.name]) { raw = cfg.dirs[project.name]; source = `dirs["${project.name}"]`; }
      else if (cfg.dirs[project.id]) { raw = cfg.dirs[project.id]; source = `dirs["${project.id}"]`; }
    }
    if (!raw && cfg.dirs.default) { raw = cfg.dirs.default; source = 'dirs["default"]'; }
  }
  const roots = await realRoots();
  const listed = roots.length ? roots.map(r => `${r.name} → ${r.real}`).join(', ') : '(none of the configured dirs exist on this device)';
  if (!raw) {
    throw new Error(`no working directory: the run did not name one, no dirs entry matches its project, and ` +
                    `dirs["default"] is not set in ${CONFIG_PATH}. Configured: ${listed}`);
  }

  const want = path.resolve(expandHome(raw));
  let real;
  try { real = await fs.promises.realpath(want); }
  catch (e) { throw new Error(`working directory ${want} (from ${source}) cannot be used: ${e.code || e.message}`); }
  try { if (!(await fs.promises.stat(real)).isDirectory()) throw new Error('not a directory'); }
  catch (e) { throw new Error(`working directory ${real} is not a usable directory (${e.message})`); }

  if (!roots.some(r => contains(r.real, real))) {
    const via = real === want ? '' : ` (${want} really is ${real})`;
    throw new Error(`refusing to run in ${want}${via} — it is not inside any directory listed in dirs. ` +
                    `Allowed: ${listed}. Add it to ${CONFIG_PATH} if that is what you meant.`);
  }
  return real;
}

// ---------------------------------------------------------------- finding the command
//
// `shell: false` means we resolve cmd[0] ourselves. On POSIX that is a PATH
// walk. On Windows it is a PATH walk crossed with PATHEXT, and then a problem:
// npm installs `claude` and `codex` as `.cmd` shims, and Node refuses to spawn
// a .cmd without a shell (it cannot be exec'd; CVE-2024-27980 closed the door
// on doing it implicitly). See runWindowsShim below for what we do about it.

const PATHEXT = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
const SHIM = /\.(cmd|bat)$/i;

function isFile(p) { try { return fs.statSync(p).isFile(); } catch { return false; } }

function resolveCommand(cmd0) {
  const candidates = [];
  const add = base => {
    if (!WIN) { candidates.push(base); return; }
    if (path.extname(base)) { candidates.push(base); return; }
    // Prefer a real executable over a shim: .exe/.com can be spawned directly.
    const exts = PATHEXT.slice().sort((a, b) => Number(SHIM.test(a)) - Number(SHIM.test(b)));
    for (const ext of exts) candidates.push(base + ext);
  };

  if (cmd0.includes('/') || (WIN && cmd0.includes('\\'))) {
    add(path.resolve(expandHome(cmd0)));
  } else {
    for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
      add(path.join(dir, cmd0));
    }
  }
  return candidates.find(isFile) || null;
}

/* Windows, .cmd/.bat only. Going through cmd.exe is unavoidable for a shim, and
 * cmd.exe's own parsing of `&`, `|`, `^` and quotes is exactly the class of bug
 * this file exists to avoid — so the prompt never goes near it. It is written
 * to stdin instead (both `claude -p` and `codex exec` read stdin when no prompt
 * argument is given), and the remaining arguments, which come from the owner's
 * own config, must be free of cmd metacharacters or the run is refused. */
const CMD_SAFE = /^[A-Za-z0-9_\-=+.,:@/\\]*$/;

function windowsShimArgv(file, rest) {
  const unsafe = rest.filter(a => !CMD_SAFE.test(a));
  if (unsafe.length) {
    throw new Error(`${path.basename(file)} is a .cmd/.bat shim, so it has to run through cmd.exe, and these ` +
                    `arguments cannot be passed safely through it: ${unsafe.join(' ')}. Point cmd[0] at the real ` +
                    `executable (for an npm shim: ["node","C:\\\\…\\\\cli.js", "{prompt}"]) in ${CONFIG_PATH}.`);
  }
  const comspec = process.env.ComSpec || process.env.COMSPEC || 'cmd.exe';
  return {
    file: comspec,
    args: ['/d', '/s', '/c', ['"' + file + '"'].concat(rest.map(a => '"' + a + '"')).join(' ')],
    opts: { windowsVerbatimArguments: true },
  };
}

/** Build the child's argv. `{prompt}` becomes one argv element, whatever is in
 *  it; with no `{prompt}` anywhere the prompt goes to stdin. */
function buildArgv(cmd, prompt) {
  const argv = cmd.slice();
  const i = argv.findIndex(a => a.includes('{prompt}'));
  if (i < 0) return { argv, stdin: prompt };
  argv[i] = argv[i].split('{prompt}').join(prompt);
  return { argv, stdin: null };
}

// ---------------------------------------------------------------- runs

const active = new Map();        // runId → entry, children we own right now
const claiming = new Map();      // runId → { eid, tries }, claims we pushed but have not resolved
const pendingResults = [];       // finished runs whose "did it say anything?" check still owes an answer
let stopping = false;

const runnerNote = t => `[atlas-runner] ${t}`;
const fullName = name => `${name}@${cfg.device}`;

function taskTitle(state, run) {
  const t = run.taskId && state.tasks[run.taskId];
  return (t && t.title) || run.id;
}

function doingFor(name) {
  for (const e of active.values()) if (e.agent === fullName(name)) return `running ${e.title}`;
  return 'idle';
}

/** The runner's own heartbeat. `runner: true` is what tells the app this agent
 *  can be summoned on this device even while it is idle. */
function ping() {
  const events = [];
  for (const name of Object.keys(cfg.agents)) {
    const agent = fullName(name);
    events.push(W.event(agent, 'agent.ping', { agent, doing: doingFor(name), runner: true }));
  }
  push(events);
  log(`ping ${MINE.join(', ')}`);
}

function preamble(run, agent, state) {
  const task = run.taskId ? state.tasks[run.taskId] : null;
  const project = (run.projectId && state.projects[run.projectId]) ||
                  (task && task.projectId && state.projects[task.projectId]) || null;
  const lines = [`You were summoned through Atlas by ${run.by || 'someone'} as ${agent}.`];
  if (task) lines.push(`Task: "${task.title}" (${task.id})${project ? ` in project "${project.name}"` : ''}.`);
  else if (project) lines.push(`Project: "${project.name}" (${project.id}).`);
  lines.push(
    `Use the Atlas MCP tools: check in first with atlas_checkin {agent:"${agent}"}` +
    (task ? `, then claim the task with atlas_task_update {id:"${task.id}", claim:true}` : '') + '.',
    `When you are done post atlas_post {kind:"result"${task ? `, task:"${task.id}"` : ''}, text:"…"}. ` +
    `If you are blocked post atlas_post {kind:"question", needs_reply:true, text:"…"} instead of guessing.`,
    '', '---', '');
  return lines.join('\n');
}

/* Claim protocol. Push `running`, pull, and take the run only if our own claim
 * is the first by `seq`. `seq` is assigned by the server at insert, so a runner
 * that pulls and sees only its own claim knows nothing earlier can appear —
 * two runners racing therefore agree on the same winner, and the loser simply
 * says nothing and forgets about it. */
async function tryClaim(run) {
  const agent = AGENT_NAMES[run.to];
  const e = put(fullName(agent), 'run', run.id, { status: 'running', device: cfg.device, startedAt: Date.now() });
  push(e);
  claiming.set(run.id, { eid: e.eid, tries: 0 });
  log(`claiming ${run.id} for ${run.to}`);
  await flush();
  await pull();
  await resolveClaim(run.id);
}

function claimWinner(runId) {
  const claims = store.events.filter(e =>
    e.ev === 'run.put' && e.id === runId && e.patch && e.patch.status === 'running');
  const ordered = claims.filter(e => Number(e.seq) > 0).sort((a, b) => Number(a.seq) - Number(b.seq));
  return ordered.length ? ordered[0] : null;
}

async function resolveClaim(runId) {
  const mine = claiming.get(runId);
  if (!mine) return;
  const winner = claimWinner(runId);
  if (!winner) {
    /* Our claim has not come back with a `seq` yet, so there is no order to
     * read and no winner to name. Wait — but not forever: if it was sent and
     * the workspace still will not number it, fail the run rather than leave it
     * `running` with nobody working on it. */
    if (store.pending.some(e => e.eid === mine.eid) || ++mine.tries < 5) return;
    claiming.delete(runId);
    const why = 'the workspace never ordered this run\'s claim, so no runner could safely take it';
    warn(`run ${runId} abandoned: ${why}`);
    push(put(fullName(AGENT_NAMES[(stateNow().runs[runId] || {}).to] || Object.keys(cfg.agents)[0]),
             'run', runId, { status: 'failed', endedAt: Date.now(), tail: runnerNote(why) }));
    return;
  }
  claiming.delete(runId);
  if (winner.eid !== mine.eid) { log(`lost ${runId} to another runner`); return; }
  await launch(runId);
}

async function launch(runId) {
  const state = stateNow();
  const run = state.runs[runId];
  if (!run) return;
  const agentName = AGENT_NAMES[run.to];
  const agent = fullName(agentName);
  const title = taskTitle(state, run);

  const cmd = cfg.agents[agentName].cmd;
  let cwd, plan;
  try {
    cwd = await resolveCwd(run, state);
    const prompt = preamble(run, agent, state) + String(run.prompt || '');
    const built = buildArgv(cmd, prompt);
    const file = resolveCommand(built.argv[0]);
    if (!file) {
      throw new Error(`${built.argv[0]} is not on this device's PATH. agents["${agentName}"].cmd in ${CONFIG_PATH} ` +
                      `names the command to start; install it or give it an absolute path.`);
    }
    plan = planSpawn(file, built, cmd, prompt);
  } catch (e) {
    warn(`run ${runId} refused: ${e.message}`);
    push(put(agent, 'run', runId, { status: 'failed', endedAt: Date.now(), tail: runnerNote(e.message) }));
    return;
  }

  const env = Object.assign({}, process.env, {
    ATLAS_AGENT: agent,
    ATLAS_URL: cfg.url,
    ATLAS_KEY: cfg.key,
    ATLAS_RUN_ID: runId,
  });

  let child;
  try {
    child = spawn(plan.file, plan.args, Object.assign({
      cwd, shell: false, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    }, plan.opts || {}));
  } catch (e) {
    warn(`run ${runId} could not start: ${e.message}`);
    push(put(agent, 'run', runId, { status: 'failed', endedAt: Date.now(), tail: runnerNote(`could not start ${plan.file}: ${e.message}`) }));
    return;
  }

  const entry = {
    id: runId, run, agent, title, child, cwd,
    started: Date.now(), ring: '', lastTail: '', killed: null, tailTimer: null, killTimer: null, done: false,
  };
  active.set(runId, entry);
  say(`▸ ${agent} run ${runId} in ${cwd} — ${title}`);

  child.on('error', e => {
    if (entry.done) return;
    entry.done = true;
    clearTimers(entry);
    active.delete(runId);
    warn(`run ${runId} could not start: ${e.message}`);
    push(put(agent, 'run', runId, { status: 'failed', endedAt: Date.now(), tail: runnerNote(`could not start: ${e.message}`) }));
  });

  const soak = buf => {
    entry.ring = (entry.ring + buf.toString('utf8')).slice(-RING_BYTES);
    if (VERBOSE) process.stderr.write(buf);
  };
  child.stdout.on('data', soak);
  child.stderr.on('data', soak);

  if (plan.stdin !== null && plan.stdin !== undefined) child.stdin.end(plan.stdin, 'utf8');
  else child.stdin.end();

  // Progress: the app shows the tail, so send it while there is still something to watch.
  entry.tailTimer = setInterval(() => {
    const tail = tailOf(entry.ring);
    if (!tail || tail === entry.lastTail) return;
    entry.lastTail = tail;
    push(put(agent, 'run', runId, { tail }));
  }, TAIL_MS);
  if (entry.tailTimer.unref) entry.tailTimer.unref();

  entry.timeout = setTimeout(() => terminate(entry, 'timeout'), cfg.timeoutMinutes * 60000);
  if (entry.timeout.unref) entry.timeout.unref();

  // 'close', not 'exit': the last thing an agent prints is usually the useful part.
  child.on('close', (code, signal) => finish(entry, code, signal));
}

/** How to actually spawn cmd[0] once it has been resolved on disk. Everything
 *  Windows-specific lives here so the POSIX path stays one line. */
function planSpawn(file, built, cmd, prompt) {
  if (!(WIN && SHIM.test(file))) {
    return { file, args: built.argv.slice(1), stdin: built.stdin };
  }
  const rest = cmd.slice(1).filter(a => !a.includes('{prompt}'));   // the prompt goes to stdin here, never to cmd.exe
  const shim = windowsShimArgv(file, rest);
  return { file: shim.file, args: shim.args, opts: shim.opts, stdin: prompt };
}

function clearTimers(entry) {
  if (entry.tailTimer) clearInterval(entry.tailTimer);
  if (entry.timeout) clearTimeout(entry.timeout);
  if (entry.killTimer) clearTimeout(entry.killTimer);
  entry.tailTimer = entry.timeout = entry.killTimer = null;
}

/** SIGTERM, then SIGKILL if it is still there. `why` is 'cancelled', 'timeout'
 *  or 'stopped' and decides what the run ends up saying. */
function terminate(entry, why, graceMs) {
  if (entry.done || entry.killed) return;
  entry.killed = why;
  log(`terminating ${entry.id} (${why})`);
  try { entry.child.kill('SIGTERM'); } catch { /* already gone */ }
  entry.killTimer = setTimeout(() => {
    try { entry.child.kill('SIGKILL'); } catch { /* already gone */ }
  }, graceMs === undefined ? KILL_GRACE_MS : graceMs);
  if (entry.killTimer.unref) entry.killTimer.unref();
}

function finish(entry, code, signal) {
  if (entry.done) return;
  entry.done = true;
  clearTimers(entry);
  active.delete(entry.id);

  const tail = tailOf(entry.ring);
  const patch = { endedAt: Date.now() };
  let outcome;

  if (entry.killed === 'stopped') {
    patch.status = 'failed';
    outcome = 'runner stopped';
    patch.tail = tail ? `${tail}\n${runnerNote(outcome)}` : runnerNote(outcome);
  } else if (entry.killed === 'timeout') {
    patch.status = 'failed';
    outcome = `timed out after ${cfg.timeoutMinutes} minute(s)`;
    patch.tail = tail ? `${tail}\n${runnerNote(outcome)}` : runnerNote(outcome);
  } else if (entry.killed === 'cancelled') {
    // Someone else set it to `cancelled`; leave that status alone and just record the ending.
    outcome = 'cancelled';
    patch.tail = tail ? `${tail}\n${runnerNote(outcome)}` : runnerNote(outcome);
  } else if (typeof code === 'number') {
    patch.status = code === 0 ? 'done' : 'failed';
    patch.exit = code;
    outcome = `exit ${code}`;
    if (tail) patch.tail = tail;
  } else {
    patch.status = 'failed';
    outcome = `killed by ${signal || 'an unknown signal'}`;
    patch.tail = tail ? `${tail}\n${runnerNote(outcome)}` : runnerNote(outcome);
  }

  push(put(entry.agent, 'run', entry.id, patch));
  say(`■ ${entry.agent} run ${entry.id} — ${outcome} (${Math.round((Date.now() - entry.started) / 1000)}s)`);

  /* A run that ends without the agent having said anything is a silence Rohit
   * would have to go digging for, so the runner speaks for it. Deferred to the
   * next successful pull: only the shared log knows whether the agent posted. */
  if (entry.killed !== 'stopped') {
    pendingResults.push({
      runId: entry.id, agent: entry.agent, started: entry.started, outcome,
      taskId: entry.run.taskId || null, projectId: entry.run.projectId || null,
      tail: patch.tail || tail || '',
    });
  }
}

/** Did the agent post its own result (or a question) since it started? If not,
 *  post one on its behalf so the run is never a dead end. */
function settleResults(state) {
  while (pendingResults.length) {
    const r = pendingResults.shift();
    const spoke = Object.values(state.messages).some(m =>
      m.by === r.agent && (m.kind === 'result' || m.kind === 'question') && Number(m.created || 0) >= r.started);
    if (spoke) { log(`${r.agent} posted its own result for ${r.runId}`); continue; }

    const channel = (r.projectId && state.projects[r.projectId]) ? r.projectId
      : (r.taskId && state.tasks[r.taskId] && state.tasks[r.taskId].projectId) || 'general';
    const excerpt = r.tail ? r.tail.slice(-1200) : '';
    const patch = {
      channel, kind: 'result',
      text: `${r.agent} finished run ${r.runId}: ${r.outcome}. It posted nothing itself, so this is its output:\n\n` +
            (excerpt || '(no output)'),
    };
    if (r.taskId && state.tasks[r.taskId]) patch.taskId = r.taskId;
    // Addressed back at whoever pressed Run, so a summoning agent finds it in its own atlas_checkin.
    const summoner = (state.runs[r.runId] || {}).by;
    if (summoner && summoner !== r.agent) patch.to = summoner;
    push(put(r.agent, 'msg', W.id('m'), patch));
    log(`posted a result for ${r.runId} on ${r.agent}'s behalf`);
  }
}

// ---------------------------------------------------------------- the loop

function claimable(state, now) {
  return W.sel.runs(state, { status: 'queued' })
    .filter(r => MINE.includes(r.to))
    .filter(r => !active.has(r.id) && !claiming.has(r.id))
    .filter(r => {
      const expires = Number(r.expires) || (Number(r.created) || now) + DAY;
      if (expires <= now) { log(`${r.id} expired ${new Date(expires).toISOString()}; leaving it`); return false; }
      return true;
    });
}

/** A run this device marked `running` that we have no child for is a leftover
 *  from a runner that was killed: nothing is going to finish it. */
function sweepOrphans(state) {
  for (const r of W.sel.runs(state, { status: 'running' })) {
    if (r.device !== cfg.device || active.has(r.id) || claiming.has(r.id)) continue;
    const agent = AGENT_NAMES[r.to] ? fullName(AGENT_NAMES[r.to]) : `runner@${cfg.device}`;
    warn(`run ${r.id} was left running by a previous runner; marking it failed`);
    push(put(agent, 'run', r.id, {
      status: 'failed', endedAt: Date.now(),
      tail: r.tail ? `${r.tail}\n${runnerNote('runner restarted')}` : runnerNote('runner restarted'),
    }));
  }
}

function watchCancels(state) {
  for (const entry of active.values()) {
    const run = state.runs[entry.id];
    if (run && run.status === 'cancelled' && !entry.killed) terminate(entry, 'cancelled');
  }
}

const sleep = n => new Promise(r => setTimeout(r, n));
const busy = () => active.size + claiming.size;

async function cycle(state) {
  for (const id of [...claiming.keys()]) await resolveClaim(id);
  settleResults(state);
  watchCancels(state);
  return stateNow();
}

async function loop() {
  let backoff = 0;
  let cycles = 0;
  let lastPing = 0;

  while (!stopping) {
    try {
      await flush();
      await pull();
      backoff = 0;

      let state = stateNow();
      if (cycles === 0) sweepOrphans(state);
      state = await cycle(state);

      if (!(ONCE && cycles > 0)) {
        for (const run of claimable(state, Date.now())) {
          if (busy() >= cfg.maxConcurrent) { log(`at maxConcurrent (${cfg.maxConcurrent}); ${run.id} waits`); break; }
          await tryClaim(run);
          state = stateNow();
        }
      }

      if (Date.now() - lastPing >= PING_MS) { ping(); lastPing = Date.now(); }
      await flush();
      cycles++;
    } catch (e) {
      cycles++;
      backoff = backoff ? Math.min(backoff * 2, BACKOFF_MAX) : BACKOFF_MIN;
      warn(`${e.message} — retrying in ${Math.round(backoff / 1000)}s`);
    }

    if (ONCE && cycles > 0 && !busy() && !pendingResults.length && !store.pending.length) break;
    await sleep(backoff || POLL_MS);
  }
}

// ---------------------------------------------------------------- shutdown

async function shutdown(signal) {
  if (stopping) return;
  stopping = true;
  warn(`${signal}: stopping${active.size ? `, terminating ${active.size} run(s)` : ''}`);

  for (const entry of active.values()) terminate(entry, 'stopped', 4000);

  const deadline = Date.now() + KILL_GRACE_MS;
  while (active.size && Date.now() < deadline) await sleep(100);
  for (const entry of [...active.values()]) finish(entry, null, 'SIGKILL');

  // Last word to the workspace: these runs are not coming back.
  for (let i = 0; i < 3 && store.pending.length; i++) {
    try { await flush(); } catch (e) { warn(`could not report the stop: ${e.message}`); await sleep(1000); }
  }
  process.exit(0);
}

process.on('SIGINT', () => { shutdown('SIGINT'); });
process.on('SIGTERM', () => { shutdown('SIGTERM'); });

// ---------------------------------------------------------------- --check

async function check() {
  let ok = true;
  say(`config   ${CONFIG_PATH}`);
  say(`url      ${cfg.url}`);
  say(`key      set, ${cfg.key.length} characters (never printed, never logged)`);
  say(`device   ${cfg.device}`);
  say(`limits   maxConcurrent ${cfg.maxConcurrent}, timeout ${cfg.timeoutMinutes} minute(s)`);

  say('agents');
  for (const [name, a] of Object.entries(cfg.agents)) {
    const file = resolveCommand(a.cmd[0]);
    if (!file) ok = false;
    say(`  ${fullName(name)}`);
    say(`    cmd    ${a.cmd.join(' ')}`);
    say(`    found  ${file || `NOT FOUND — "${a.cmd[0]}" is not on PATH`}`);
    if (file && WIN && SHIM.test(file)) say('    note   .cmd shim: the prompt will be sent on stdin, not in argv');
    if (!a.cmd.some(x => x.includes('{prompt}'))) say('    note   no {prompt} in cmd: the prompt will be sent on stdin');
  }

  say('dirs');
  for (const [name, raw] of Object.entries(cfg.dirs)) {
    const want = path.resolve(expandHome(raw));
    let real = null;
    try { real = await fs.promises.realpath(want); } catch { ok = false; }
    say(`  ${name.padEnd(16)} ${want}${real && real !== want ? ` → ${real}` : ''}${real ? '' : '   MISSING'}`);
  }

  try {
    await pull();
    const state = stateNow();
    const waiting = W.sel.runs(state, { status: 'queued' }).filter(r => MINE.includes(r.to));
    say(`workspace  reachable — ${store.events.length} event(s), seq ${store.seq}`);
    say(`queued for this device: ${waiting.length}${waiting.length ? ' → ' + waiting.map(r => `${r.id} (${r.to})`).join(', ') : ''}`);
    const others = W.sel.summonable(state).filter(a => !MINE.includes(a.agent));
    if (others.length) say(`other summonable agents: ${others.map(a => a.agent + (a.online ? '' : ' (quiet)')).join(', ')}`);
  } catch (e) {
    ok = false;
    say(`workspace  UNREACHABLE — ${e.message}`);
  }

  say(ok ? '\nOK — this device can be summoned.' : '\nNot ready — fix the lines above.');
  process.exit(ok ? 0 : 1);
}

// ---------------------------------------------------------------- go

if (CHECK) {
  await check();
} else {
  say(`atlas-runner on ${cfg.device}: offering ${MINE.join(', ')}${ONCE ? ' (one cycle)' : ''}`);
  await loop();
  /* --once: everything started here has finished and every event has been sent.
   * A signal instead means shutdown() is still terminating children and getting
   * their last words out, and it owns the exit — leaving now would lose them. */
  if (!stopping) process.exit(0);
}

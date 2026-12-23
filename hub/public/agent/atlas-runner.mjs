#!/usr/bin/env node
/*
 * atlas-runner: start agents on this device when someone in Atlas asks.
 * Node 18+, no dependencies (Node 22's WebSocket makes it live). Run it at login (install.sh does).
 *
 * It holds one live subscription to the hub (atlas-live.mjs) that says when a run is queued
 * for this device's agents or one of its runs is cancelled; only then, and for a heartbeat
 * every few minutes that keeps "codex@rog can be started" lit, does it call the hub. Without
 * the Convex client installed it polls slowly instead. Given a run, it
 * claims one — the hub decides the winner in a single transaction — starts the
 * agent's command line with the prompt, streams the tail of its output back,
 * and reports how it ended. If the agent said nothing in Atlas itself, the hub
 * posts the tail for it, so a run is never a dead end.
 *
 * Agents run through the official Claude Code and Codex CLIs, signed in with
 * this machine owner's own subscription. The runner never sees a model key or
 * a login token; it only starts the CLI.
 *
 * It keeps the kit up to date (atlas-kit.mjs): it reports its kit version with
 * each poll, checks for a newer signed kit 30 to 90 s after it starts and every
 * 6 hours after, and checks at once when someone presses Update in Atlas. A new
 * kit is applied only when no run is going (a run is never killed for it; after
 * Update is pressed, new runs wait in the queue until it is in); then the runner
 * exits with code 75 and its service manager starts it on the new code. A failed
 * update is tried again in 5 minutes, up to 3 times. With "autoUpdate": false,
 * the scheduled checks only report, and a kit is applied only when someone
 * presses Update.
 *
 * Config: ~/.atlas/agent.json (chmod 600; override with --config). setup.sh
 * writes it with `--pair`:
 * {
 *   "url": "https://os.krnl.studio",
 *   "key": "<the device key>",
 *   "device": "macbook",
 *   "agents": {
 *     "claude-code": { "preset": "claude" },
 *     "codex":       { "preset": "codex" },
 *     "my-tool":     { "cmd": ["my-tool", "--prompt", "{prompt}"] }
 *   },
 *   "dirs": { "default": "~/code", "Vale by ResumeGuru": "~/code/vale" },
 *   "maxConcurrent": 1,
 *   "timeoutMinutes": 60,
 *   "autoUpdate": true
 * }
 *
 * Security, unchanged from the first runner: the command line comes from this
 * file, never from the run; no shell; the prompt is one argv element (or
 * stdin); the working directory must resolve inside a `dirs` entry after
 * realpath; the key goes only to the Authorization header.
 *
 * Levels and folders (KOB-11): the claim says how far a run reaches. An edit
 * run (the owner's, and people the owner lets edit) has a shell and files, in
 * the projects folder: `dirs`, which setup asks for (--projects sets it). A
 * chat run has the KRNL OS tools only (atlas-tools.mjs runPresets), so only the
 * claude and codex presets take one. A run with no projects folder to use, and
 * every chat run, works in an empty folder of its own under runs/ beside this
 * file, removed a week after it was last used. The {"default": "~"} that older
 * setups wrote (the whole home folder) counts as no projects folder. A claim
 * that does not say edit is taken as chat.
 *
 * Sealed runs: claiming a run returns its own token, and the child gets that
 * (ATLAS_RUN_TOKEN), never the device key. The token speaks only as the run's
 * agent, with no more than its starter can reach, and only while the run is
 * going. Every run gets its own systemd scope (atlas-run-<id>.scope) on Linux
 * with a systemd user manager, elsewhere its own process group, so a cancel, a
 * timeout or stopping the runner stops all of it, not just the child.
 * For someone else's run (a held run), the claim also returns a release secret
 * the runner keeps to itself. While such a run is held, the hub cuts every call
 * from this device to that person's access, and only the release secret (or
 * the owner, on the Agents page) lets go. The runner sends it once everything
 * the run started is gone. The runner stops known leftovers when it can
 * still verify their ownership. A run that sets out to escape can:
 * `systemd-run --user`, cron or launchd leave a scope, and setsid or a double
 * fork leaves a process group (macOS, and Linux without systemd). This keeps
 * careless runs from outliving their release; it is no wall against a hostile
 * one (docs/folders.md, "Sealed runs"). The owner's own runs narrow nothing and
 * get no secret, so what they start (a dev server the owner asked for) keeps
 * going after they end, and after the runner stops or updates. The runner
 * also sends a heartbeat for each run at least every few minutes, quiet or not,
 * so its token keeps working. A hub that issues no token (an older one) gets
 * the old behaviour: the child has the device key. On Windows, only the child
 * is tracked.
 *
 * Claims are retried safely: each claim carries a nonce, kept in claims.json beside the config until
 * the claim is answered. If the answer is lost (no response, a dropped connection, a server error),
 * the claim is sent again with the same nonce and the hub returns the same win with the same token and
 * release secret. Before spawning, the runner needs a one-time launch authorisation from the hub.
 * If no authorisation comes back, the runner leaves the claim held and logs why.
 *
 * Conversations: a run the hub hands over with `resume` continues that CLI
 * session (claude --resume, codex exec resume) in the directory it was made
 * in, when the session is still on this device. An interactive session that
 * has ended (`resume.live`, KOB-15) is found by its id: its folder comes from
 * the CLI's own file, and one still open here is never resumed. When the
 * decision is made before starting the CLI, the run can instead start fresh.
 * Once the CLI has started, its exit is final for this run. A fresh
 * Claude Code run is given its session id (--session-id); a fresh Codex run's
 * is read from the session file Codex wrote for exactly this run (its working
 * directory and prompt), made since it started, naming a session no older
 * file names. The last report names the session, so the hub can
 * hand it to the next run in the same conversation with the same audience.
 * Only the claude and codex presets keep sessions. An older hub sends no
 * `resume` and ignores the report's `session`.
 *
 * Flags: --once (one cycle, wait for what it started, exit), --check
 * (validate config and connection, exit), --verbose,
 * --pair <site url> <code> [--kit-key <key>] (connect this device and write the config; the key
 * is the public half of the kit key of a KRNL OS on this computer, which setup.sh passes on),
 * --projects <folder> (the folder edit runs work in, written to the config;
 * with no folder, prints the one set).
 */
import fs from 'node:fs';
import os from 'node:os';
import { createServer } from 'node:net';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

// First, before anything else from the kit is loaded: finish a kit update that was interrupted
// half way (atlas-kit-recover.mjs, builtins only). The kit's own modules are imported after it,
// and dynamically, because static imports are all loaded before any code runs, so a half-swapped
// atlas-live.mjs could otherwise stop the runner before the swap is repaired.
const recovered = (await import('./atlas-kit-recover.mjs').catch(() => null))?.recoverKit();
if (recovered) console.log(`[atlas-runner] finished an interrupted kit update${recovered.version ? ` to ${recovered.version}` : ` (${[...recovered.failed, ...recovered.stuck].join(', ')} left for the next check)`}`);
const { live } = await import('./atlas-live.mjs');
const { runPresets } = await import('./atlas-tools.mjs');
// Kit updates. Without atlas-kit.mjs beside it (a runner copied by hand) the runner works, without them.
const kit = await import('./atlas-kit.mjs').catch(() => null);

const WIN = process.platform === 'win32';
const argv = process.argv.slice(2);
const flag = (f) => argv.includes(`--${f}`);
const opt = (f) => {
  const i = argv.indexOf(`--${f}`);
  return i >= 0 ? argv[i + 1] : undefined;
};
const ONCE = flag('once');
const CHECK = flag('check');
const VERBOSE = flag('verbose');
const CONFIG_PATH = path.resolve(opt('config') || process.env.ATLAS_CONFIG || path.join(os.homedir(), '.atlas', 'agent.json'));

// While a run is going: how often to look for a cancel when there is no live connection.
const POLL_MS = Number(process.env.ATLAS_RUNNER_POLL_MS) || 5000;
// Without a live connection, idle: a poll every 30 s (it was every 5 s, which cost more than everything else together).
const IDLE_POLL_MS = Number(process.env.ATLAS_RUNNER_IDLE_MS) || 30_000;
// With one: just a heartbeat, so Atlas keeps showing this device's agents as ready (it shows them for 3 minutes).
const HEARTBEAT_MS = 150_000;
const TAIL_MS = Number(process.env.ATLAS_RUNNER_TAIL_MS) || 15000;
// A run that prints nothing still gets a heartbeat this often, so its token keeps working (it stops after 30 minutes of silence).
const RUN_BEAT_MS = Number(process.env.ATLAS_RUNNER_BEAT_MS) || 4 * 60_000;
const KILL_GRACE_MS = 10_000;
// After a run's child exits, what it left going gets this long to end by itself before it is killed.
const LEFT_GRACE_MS = Number(process.env.ATLAS_RUNNER_GRACE_MS) || 5000;
const TAIL_BYTES = 3000;
const RING_BYTES = 32768;
const RUNNER_ID = randomUUID();

const log = (...a) => VERBOSE && console.error('[atlas-runner]', ...a);
const say = (...a) => console.log('[atlas-runner]', ...a);
function die(msg) {
  console.error(`[atlas-runner] ${msg}`);
  process.exit(1);
}

// ------------------------------------------------------------ finding programs

const expandHome = (p) => (p === '~' || p.startsWith('~/') || (WIN && p.startsWith('~\\')) ? path.join(os.homedir(), p.slice(1)) : p);
const PATHEXT = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
const SHIM = /\.(cmd|bat)$/i;
const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

function resolveCommand(cmd0) {
  const out = [];
  const add = (base) => {
    if (!WIN || path.extname(base)) return out.push(base);
    // A real executable beats an npm .cmd shim.
    for (const ext of PATHEXT.slice().sort((a, b) => Number(SHIM.test(a)) - Number(SHIM.test(b)))) out.push(base + ext);
  };
  if (cmd0.includes('/') || (WIN && cmd0.includes('\\'))) add(path.resolve(expandHome(cmd0)));
  else for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) add(path.join(dir, cmd0));
  return out.find(isFile) || null;
}

/** On Windows, npm installs CLIs as .cmd shims, which need cmd.exe and its
 *  quoting. When the shim just runs a JS file with node, run that file
 *  directly instead: [node, script]. */
function throughShim(file) {
  if (!(WIN && SHIM.test(file))) return null;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
  const m = /"%~?dp0%\\?([^"%]+?\.[cm]?js)"/i.exec(text);
  const script = m && path.join(path.dirname(file), m[1]);
  return script && isFile(script) ? [process.execPath, script] : null;
}

// ------------------------------------------------------------ presets

const MCP_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), 'atlas-mcp.mjs');
/** The command lines for the built-in agents (atlas-tools.mjs). */
const PRESETS = runPresets(MCP_PATH);
const CHAT_PRESETS = runPresets(MCP_PATH, process.execPath, 'chat');
const PRESET_BIN = { claude: 'claude', codex: 'codex' };

/** Is this CLI here, and signed in? Asks the CLI itself; reads no tokens. */
function probe(preset) {
  const bin = resolveCommand(PRESET_BIN[preset]);
  if (!bin) return { installed: false, ready: false, note: 'not installed' };
  const [exe, ...pre] = throughShim(bin) || [bin];
  // Fixed arguments only, so a shell is safe here for a shim with no JS entry.
  const run = (args) => spawnSync(exe, [...pre, ...args], { encoding: 'utf8', timeout: 20_000, shell: WIN && SHIM.test(exe) });
  if (preset === 'claude') {
    const r = run(['auth', 'status']);
    let ok = false;
    try {
      ok = !!JSON.parse(r.stdout || '{}').loggedIn;
    } catch {
      ok = r.status === 0 && !/not logged in/i.test(r.stdout + r.stderr);
    }
    return { installed: true, bin, ready: ok, note: ok ? 'signed in' : 'run: claude auth login' };
  }
  const r = run(['login', 'status']);
  const ok = r.status === 0 && /logged in/i.test(r.stdout + r.stderr);
  return { installed: true, bin, ready: ok, note: ok ? (r.stdout + r.stderr).trim().split('\n')[0] : 'run: codex login' };
}

/** --pair <site> <code>: trade the one-time code for this device's key and
 *  write the config. Keeps an existing config's folders and custom agents. */
async function pair(site, code) {
  if (!/^https?:\/\//.test(site || '') || !code) die('usage: atlas-runner.mjs --pair <site url> <code> [--kit-key <key>]');
  // A KRNL OS on this computer vouches for its own kit with this key (atlas-kit.mjs kitTrust). It means
  // nothing for any other address, whose kit must carry KRNL OS's signature, so it is refused there.
  const kitKey = opt('kit-key');
  if (kitKey !== undefined && !(kit?.isKitKey(kitKey) && kit.isLoopbackUrl(site))) die('--kit-key takes the key a KRNL OS on this computer shows in its setup command, for its own address only');
  const device = (opt('device') || os.hostname().split('.')[0]).toLowerCase().replace(/[^a-z0-9-]/g, '-').replace(/^-+|-+$/g, '') || 'device';
  const found = { 'claude-code': probe('claude'), codex: probe('codex') };
  const here = Object.entries(found).filter(([, f]) => f.installed);
  if (!here.length) die('Neither Claude Code nor Codex is installed here. Install one, sign in, and run this again.');
  const res = await fetch(`${site.replace(/\/+$/, '')}/api/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code, device, found: Object.entries(found).map(([name, f]) => ({ name, ready: f.ready, note: f.note })) }),
    signal: AbortSignal.timeout(30_000),
  }).catch((e) => die(`cannot reach ${site}: ${e.message}`));
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) die(data.error?.message || `pairing failed (HTTP ${res.status})`);
  let old = {};
  try {
    old = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    /* first time */
  }
  const agents = { ...(old.agents || {}) };
  for (const [name] of here) agents[name] = { preset: name === 'codex' ? 'codex' : 'claude' };
  const config = {
    url: site.replace(/\/+$/, ''),
    key: data.result.key,
    // Only from this pairing's command: a key kept from an earlier home would vouch for nothing here.
    ...(kitKey ? { kitKey } : {}),
    device,
    agent: `${here[0][0]}@${device}`,
    agents,
    // The projects folder survives re-pairing; setup asks for one when there is none (--projects).
    dirs: old.dirs && typeof old.dirs === 'object' && !homeOnly(old.dirs) ? old.dirs : {},
    maxConcurrent: old.maxConcurrent ?? 1,
    timeoutMinutes: old.timeoutMinutes ?? 60,
    // The owner's opt-out survives re-pairing: an absent setting would otherwise load as on.
    ...(typeof old.autoUpdate === 'boolean' ? { autoUpdate: old.autoUpdate } : {}),
  };
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true, mode: 0o700 });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(CONFIG_PATH, 0o600);
  console.log(`✓ connected to ${data.result.workspace} as ${device}`);
  for (const [name, f] of Object.entries(found)) console.log(`${f.ready ? '✓' : f.installed ? '!' : '·'} ${name}@${device}: ${f.note}`);
  process.exit(0);
}

if (flag('pair')) {
  const i = argv.indexOf('--pair');
  await pair(argv[i + 1], argv[i + 2]);
}

const norm = (p) => (WIN ? p.toLowerCase() : p);
const inside = (root, p) => norm(p) === norm(root) || norm(p).startsWith(norm(root.endsWith(path.sep) ? root : root + path.sep));

/** The `{"default": "~"}` older setups wrote: agents anywhere in the home folder. It counts as no projects folder (KOB-11). */
function homeOnly(dirs) {
  const names = Object.keys(dirs || {});
  return names.length === 1 && names[0] === 'default' && ['~', '~/', '~\\'].includes(String(dirs.default).trim());
}

/** --projects <folder>: the one folder edit runs work in, kept in the config as dirs.default. Not the whole home
 *  folder or drive, and not the kit's own folder, which holds the device key. With no folder, it prints the one
 *  set, if any (setup.sh shows it). */
function setProjects(folder) {
  if (!folder || folder.startsWith('--')) {
    try {
      const dirs = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')).dirs;
      if (dirs && typeof dirs === 'object' && !homeOnly(dirs) && typeof dirs.default === 'string') console.log(dirs.default);
    } catch {
      /* not connected yet: none */
    }
    process.exit(0);
  }
  let real;
  try {
    real = fs.realpathSync(path.resolve(expandHome(folder)));
  } catch (e) {
    die(`${folder} cannot be used (${e.code || e.message}). Make the folder first, then run this again.`);
  }
  if (!fs.statSync(real).isDirectory()) die(`${folder} is not a folder`);
  if (real === fs.realpathSync(os.homedir()) || path.dirname(real) === real) die('Choose the folder your projects are in, not your whole home folder or drive.');
  const kitDir = path.dirname(CONFIG_PATH);
  if (inside(fs.existsSync(kitDir) ? fs.realpathSync(kitDir) : kitDir, real)) die(`Choose a folder outside ${kitDir}: it holds this device's key.`);
  let c;
  try {
    c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    die(`cannot read ${CONFIG_PATH} (${e.code || e.message}). Connect this device first: run the setup command from Agents → Connect a device.`);
  }
  c.dirs = { ...(c.dirs && typeof c.dirs === 'object' && !homeOnly(c.dirs) ? c.dirs : {}), default: real };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(c, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(CONFIG_PATH, 0o600);
  console.log(`✓ edit runs work in ${real}`);
  process.exit(0);
}

if (flag('projects')) setProjects(opt('projects'));

// ------------------------------------------------------------ config

const TEMPLATE = JSON.stringify(
  {
    url: 'https://os.krnl.studio',
    key: '<key from Settings → Agents>',
    device: os.hostname().split('.')[0].toLowerCase().replace(/[^a-z0-9-]/g, ''),
    agents: { 'claude-code': { preset: 'claude' }, codex: { preset: 'codex' } },
    dirs: { default: '~/code' },
    maxConcurrent: 1,
    timeoutMinutes: 60,
  },
  null,
  2,
);

function loadConfig() {
  if (path.basename(CONFIG_PATH).toLowerCase() === 'claims.json') {
    die('the config file cannot be named claims.json because the runner uses that name for claims. Rename the config file and try again.');
  }
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (e) {
    die(e.code === 'ENOENT' ? `no config at ${CONFIG_PATH}. Write one (chmod 600):\n\n${TEMPLATE}\n` : `cannot read ${CONFIG_PATH}: ${e.message}`);
  }
  // It holds the key. Another account on this machine being able to read it is a refusal, not a warning.
  if (!WIN && fs.statSync(CONFIG_PATH).mode & 0o077) die(`${CONFIG_PATH} can be read by other accounts. Run: chmod 600 ${CONFIG_PATH}`);
  let c;
  try {
    c = JSON.parse(raw);
  } catch (e) {
    die(`${CONFIG_PATH} is not valid JSON: ${e.message}`);
  }
  const bad = [];
  if (!/^https?:\/\//.test(c.url || '')) bad.push('url must be the KRNL OS address (https://os.krnl.studio)');
  if (typeof c.key !== 'string' || c.key.length < 20) bad.push('key must be a key from Settings → Agents');
  if (typeof c.device !== 'string' || !/^[A-Za-z0-9_-]+$/.test(c.device || '')) bad.push('device must be a short name with no spaces or "@"');
  const agents = {};
  const chat = {}; // the command line for a chat run: presets only (atlas-tools.mjs runPresets)
  for (const [name, a] of Object.entries(c.agents || {})) {
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) bad.push(`agent name "${name}" must have no spaces or "@"`);
    else if (a?.preset) {
      if (!PRESETS[a.preset]) bad.push(`agents["${name}"].preset must be "claude" or "codex"`);
      else {
        agents[name] = PRESETS[a.preset](resolveCommand(PRESET_BIN[a.preset]) || PRESET_BIN[a.preset]);
        chat[name] = CHAT_PRESETS[a.preset](resolveCommand(PRESET_BIN[a.preset]) || PRESET_BIN[a.preset]);
      }
    } else if (!Array.isArray(a?.cmd) || !a.cmd.length || a.cmd.some((x) => typeof x !== 'string' || !x)) bad.push(`agents["${name}"] needs a preset ("claude" or "codex") or a cmd array`);
    else agents[name] = a.cmd.slice();
  }
  if (!Object.keys(agents).length) bad.push('agents needs at least one entry');
  const dirs = c.dirs === undefined ? {} : c.dirs;
  if (!dirs || typeof dirs !== 'object' || Array.isArray(dirs) || Object.values(dirs).some((d) => typeof d !== 'string' || !d)) bad.push('dirs must name folders, e.g. {"default": "~/code"}; edit runs work only inside these');
  const maxConcurrent = c.maxConcurrent === undefined ? 1 : Number(c.maxConcurrent);
  const timeoutMinutes = c.timeoutMinutes === undefined ? 60 : Number(c.timeoutMinutes);
  if (!Number.isInteger(maxConcurrent) || maxConcurrent < 1) bad.push('maxConcurrent must be a whole number ≥ 1');
  if (!(timeoutMinutes > 0)) bad.push('timeoutMinutes must be positive');
  if (c.autoUpdate !== undefined && typeof c.autoUpdate !== 'boolean') bad.push('autoUpdate must be true or false');
  if (c.kitKey !== undefined && typeof c.kitKey !== 'string') bad.push('kitKey must be the key from the setup command');
  if (bad.length) die(`${CONFIG_PATH} is not usable:\n  - ${bad.join('\n  - ')}\n\nThe shape is:\n\n${TEMPLATE}\n`);
  const presets = Object.fromEntries(Object.entries(c.agents || {}).filter(([, a]) => a?.preset).map(([n, a]) => [n, a.preset]));
  return { url: c.url.replace(/\/+$/, ''), key: c.key, kitKey: c.kitKey, device: c.device, agents, chat, presets, dirs, maxConcurrent, timeoutMinutes, autoUpdate: c.autoUpdate !== false };
}

const cfg = loadConfig();
const full = (name) => `${name}@${cfg.device}`;
const MINE = Object.fromEntries(Object.keys(cfg.agents).map((n) => [full(n), n]));
const SPEAKER = full(Object.keys(cfg.agents)[0]);

async function api(action, args = {}) {
  const res = await fetch(`${cfg.url}/api/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${cfg.key}` },
    body: JSON.stringify({ agent: SPEAKER, action, args }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) {
    const err = new Error(data.error?.message || `HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data.result;
}

// ------------------------------------------------------------ where a run may work

/** The folders edit runs may work in, read from the config each time, so --projects takes effect without a restart.
 *  The whole home folder that older setups gave is none. */
function projectDirs() {
  let dirs = cfg.dirs;
  try {
    const c = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    dirs = c.dirs && typeof c.dirs === 'object' && !Array.isArray(c.dirs) ? c.dirs : {};
  } catch {
    /* unreadable for now: the folders it had when the runner started */
  }
  return homeOnly(dirs) ? {} : Object.fromEntries(Object.entries(dirs).filter(([, d]) => typeof d === 'string' && d));
}

async function rootsOf(dirs) {
  const roots = [];
  for (const [name, raw] of Object.entries(dirs)) {
    try {
      roots.push({ name, real: await fs.promises.realpath(path.resolve(expandHome(String(raw)))) });
    } catch {
      log(`dirs["${name}"] does not exist here`);
    }
  }
  return roots;
}

/** A run's own empty folder (KOB-11), for a chat run and for an edit run with no projects folder to use. It is
 *  removed a week after it was last used (sweepScratch). */
const SCRATCH = path.join(path.dirname(CONFIG_PATH), 'runs');
const SCRATCH_KEEP_MS = 7 * 86_400_000;
const scratchName = (id) => String(id).replace(/[^A-Za-z0-9_-]/g, '_');

const scratchFile = () => path.join(STATE_DIR, 'scratch.json');
const ownScratchName = (name) => /^[A-Za-z0-9_-]+(?:\.stdin)?$/.test(name);

function readScratch() {
  try {
    privateStateDir(STATE_DIR, false);
    const saved = JSON.parse(fs.readFileSync(scratchFile(), 'utf8'));
    const entries = Array.isArray(saved) ? saved.map((name) => [name, null]) : Object.entries(saved);
    return new Map(entries.filter(([name, id]) => typeof name === 'string' && ownScratchName(name) &&
      (id === null || (Array.isArray(id) && id.length === 2 && id.every(Number.isSafeInteger)))));
  } catch {
    return new Map();
  }
}

function writeScratch(made) {
  try {
    privateStateDir(STATE_DIR, true);
    writePrivateState(scratchFile(), Object.fromEntries(made));
  } catch {
    log('could not keep the list of run folders');
  }
}

async function scratchFor(run) {
  await fs.promises.mkdir(SCRATCH, { recursive: true, mode: 0o700 });
  const name = scratchName(run.id);
  const dir = path.join(SCRATCH, name);
  let created = false;
  try {
    await fs.promises.mkdir(dir, { mode: 0o700 });
    created = true;
  } catch (e) {
    if (e.code !== 'EEXIST' || !(await fs.promises.stat(dir)).isDirectory()) throw e;
  }
  if (created) {
    const st = await fs.promises.lstat(dir).catch(() => null);
    if (st?.isDirectory() && Number.isSafeInteger(st.dev) && Number.isSafeInteger(st.ino)) {
      const made = readScratch();
      made.set(name, [st.dev, st.ino]);
      writeScratch(made);
    }
  }
  return touch(await fs.promises.realpath(dir));
}

/** A run folder is kept for a week from when it was last used. */
async function touch(dir) {
  const now = new Date();
  await fs.promises.utimes(dir, now, now).catch(() => {});
  return dir;
}

async function touchScratch(dir) {
  const root = await fs.promises.realpath(SCRATCH).catch(() => null);
  if (root && dir !== root && inside(root, dir)) {
    const top = path.join(root, path.relative(root, dir).split(path.sep)[0]);
    if (top !== dir) await touch(top);
    await touch(dir);
  }
  return dir;
}

/** Remove old scratch directories only if the recorded identity still matches. */
function sweepScratch() {
  if (starting.size) return;
  let root;
  try {
    root = fs.realpathSync(SCRATCH);
  } catch {
    return;
  }
  const busy = new Set();
  for (const [id, entry] of active) {
    busy.add(scratchName(id));
    if (entry.cwd !== root && inside(root, entry.cwd)) busy.add(path.relative(root, entry.cwd).split(path.sep)[0]);
  }
  const made = readScratch();
  const before = made.size;
  for (const [name, identity] of made) {
    if (busy.has(name) || name.endsWith('.stdin')) continue;
    const dir = path.join(root, name);
    try {
      const st = fs.lstatSync(dir);
      if (!identity) continue; // A name from a legacy ledger does not identify its current entry.
      if (st.dev !== identity[0] || st.ino !== identity[1]) made.delete(name);
      else if (Date.now() - st.mtimeMs > SCRATCH_KEEP_MS) {
        if (st.isDirectory()) fs.rmSync(dir, { recursive: true });
        else fs.unlinkSync(dir);
        made.delete(name);
      }
    } catch (e) {
      if (e.code === 'ENOENT') made.delete(name);
      else log(`could not remove ${dir}: ${e.message}`);
    }
  }
  if (made.size !== before) writeScratch(made);
}

/** Where a run works. A chat run, and an edit run with no projects folder that fits, works in a folder of its own. */
async function resolveCwd(run, level) {
  if (level !== 'edit') return scratchFor(run);
  const dirs = projectDirs();
  const raw = run.cwd || (run.project && dirs[run.project]) || dirs.default;
  if (!raw) return scratchFor(run);
  const roots = await rootsOf(dirs);
  const allowed = roots.map((r) => `${r.name} → ${r.real}`).join(', ') || (Object.keys(dirs).length ? '(none exist)' : '(none: this device has no projects folder)');
  const want = path.resolve(expandHome(String(raw)));
  let real;
  try {
    real = await fs.promises.realpath(want);
    if (!(await fs.promises.stat(real)).isDirectory()) throw new Error('not a directory');
  } catch (e) {
    throw new Error(`working directory ${want} cannot be used (${e.code || e.message})`);
  }
  if (!roots.some((r) => inside(r.real, real))) throw new Error(`refusing to run in ${want}: it is not inside any dirs entry. Allowed: ${allowed}`);
  return real;
}

/** Where a conversation being resumed was made, if this run may work there: a run's own folder, or for an edit run
 *  a projects folder. Null otherwise. */
async function resumeCwd(raw, level) {
  try {
    const real = await fs.promises.realpath(path.resolve(expandHome(String(raw))));
    const scratch = await fs.promises.realpath(SCRATCH).catch(() => null);
    if (scratch && real !== scratch && inside(scratch, real)) return touchScratch(real);
    if (level === 'edit' && (await rootsOf(projectDirs())).some((r) => inside(r.real, real))) return real;
  } catch {
    /* gone */
  }
  return null;
}

// ------------------------------------------------------------ agent sessions

const SESSION_ID = /^[A-Za-z0-9_-]{8,80}$/;
const CODEX_FILE = /-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;
// rollout-YYYY-MM-DDThh-mm-ss-<id>.jsonl, in local time, as Codex names them.
const CODEX_TIME = /^rollout-(\d{4})-(\d\d)-(\d\d)T(\d\d)-(\d\d)-(\d\d)-/;
const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const codexHome = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

/** The first `bytes` of a file, as text ('' if it cannot be read). */
async function head(file, bytes) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const buf = Buffer.alloc(bytes);
    const { bytesRead } = await fh.read(buf, 0, bytes, 0);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return '';
  } finally {
    await fh?.close();
  }
}

/** The day folders Codex may have filed a session under between `since` and now (it uses local dates). */
function codexDays(since) {
  const pad = (n) => String(n).padStart(2, '0');
  const out = new Set();
  for (const t of [since, Date.now()]) {
    const d = new Date(t);
    out.add(path.join(String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate())));
    out.add(path.join(String(d.getUTCFullYear()), pad(d.getUTCMonth() + 1), pad(d.getUTCDate())));
  }
  return [...out];
}

/** Codex's session files, by id (sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl): in `days`, or all of them. */
async function codexFiles(days) {
  const root = path.join(codexHome(), 'sessions');
  const ls = (dir) => fs.promises.readdir(dir).catch(() => []);
  if (!days) {
    days = [];
    for (const y of await ls(root)) for (const m of await ls(path.join(root, y))) for (const d of await ls(path.join(root, y, m))) days.push(path.join(y, m, d));
  }
  const out = [];
  for (const day of days) {
    for (const name of await ls(path.join(root, day))) {
      const m = CODEX_FILE.exec(name);
      const t = CODEX_TIME.exec(name);
      // When the name says it was made (NaN when it says nothing readable).
      const at = t ? new Date(+t[1], t[2] - 1, +t[3], +t[4], +t[5], +t[6]).getTime() : NaN;
      if (m) out.push({ id: m[1], file: path.join(root, day, name), at });
    }
  }
  return out;
}

/** The files a CLI session is kept in: all of them, or for Codex those of the days since a run started. */
async function sessionFiles(preset, id, since) {
  if (preset === 'codex') return (await codexFiles(since && codexDays(since))).filter((f) => f.id === id).map((f) => f.file);
  const projects = path.join(claudeHome(), 'projects');
  const dirs = await fs.promises.readdir(projects).catch(() => []);
  return dirs.map((dir) => path.join(projects, dir, `${id}.jsonl`)).filter(isFile);
}

/** Whether a CLI session is still on this device, to resume. */
const hasSession = async (preset, id) => (await sessionFiles(preset, id)).length > 0;

/** The folder an interactive session was made in (KOB-15). The hub keeps only the folder's name, so it comes from the
 *  CLI's own file: a Claude Code transcript's lines carry `cwd`, and a Codex session file opens with it. */
async function sessionCwd(preset, id) {
  const cwdOf = (line) => {
    try {
      const o = JSON.parse(line);
      const cwd = (o?.payload ?? o)?.cwd;
      return typeof cwd === 'string' && cwd ? cwd : null;
    } catch {
      return null; // a line cut short
    }
  };
  if (preset === 'codex') {
    const f = (await codexFiles()).find((x) => x.id === id);
    return f ? cwdOf((await head(f.file, 1 << 20)).split('\n')[0]) : null;
  }
  const projects = path.join(claudeHome(), 'projects');
  for (const dir of await fs.promises.readdir(projects).catch(() => [])) {
    const file = path.join(projects, dir, `${id}.jsonl`);
    if (!isFile(file)) continue;
    for (const line of (await head(file, 1 << 20)).split('\n')) {
      const cwd = cwdOf(line);
      if (cwd) return cwd;
    }
  }
  return null;
}

/** Whether an interactive session is still open here: a CLI process its SessionStart hook noted
 *  (~/.atlas/sessions/<pid>.json) is still running. The hub never hands over one heard from in the last
 *  10 minutes; this catches one that is open but quiet. A reused pid counts as open, which only starts fresh. */
async function sessionOpen(id) {
  const dir = path.join(os.homedir(), '.atlas', 'sessions');
  for (const name of await fs.promises.readdir(dir).catch(() => [])) {
    const pid = Number(/^(\d+)\.json$/.exec(name)?.[1]);
    if (!pid) continue;
    try {
      if (JSON.parse(await fs.promises.readFile(path.join(dir, name), 'utf8'))?.id !== id) continue;
      process.kill(pid, 0);
      return true;
    } catch (err) {
      if (err?.code === 'EPERM') return true; // running, as another user
    }
  }
  return false;
}

/** The session a fresh Codex run made: the one file written since it started that Codex made for this
 *  directory and holds this run's whole prompt. None, rather than a guess, when that is not exactly one
 *  (or it is a session another run here has). */
async function codexSessionOf(cwd, since, prompt, taken) {
  const needle = JSON.stringify(prompt).slice(1, -1);
  const hits = new Set();
  for (const { id, file } of await codexFiles(codexDays(since))) {
    if (taken.has(id)) continue;
    const st = await fs.promises.stat(file).catch(() => null);
    if (!st || st.mtimeMs < since) continue;
    const text = await head(file, 4 << 20);
    const nl = text.indexOf('\n');
    let meta;
    try {
      meta = JSON.parse(nl < 0 ? text : text.slice(0, nl));
    } catch {
      continue;
    }
    const m = meta?.payload ?? meta;
    if (m?.id === id && m?.cwd === cwd && text.includes(needle)) hits.add(id);
  }
  if (hits.size !== 1) return null;
  const [id] = hits;
  // A run with a shell could write a file of its own naming a session made before it (someone else's,
  // private), with this run's directory and prompt, to have that session filed as this run's. So every
  // file naming the id, the one found too, must have been made since the run started: by the time in
  // its name and by when the file system says it was created (its birth time; where there is none, its
  // last change, which a file made earlier and renamed since also has).
  for (const f of await codexFiles()) {
    if (f.id !== id) continue;
    const st = await fs.promises.stat(f.file).catch(() => null);
    if (!st || !(f.at >= since) || (st.birthtimeMs || st.ctimeMs) < since) return null;
  }
  return id;
}

/** `codex exec … {prompt}` as `codex exec resume … <id> {prompt}`. The sandbox goes as config:
 *  `exec resume` takes no --sandbox. */
function codexResume(cmd, id) {
  const out = [];
  for (let i = 0; i < cmd.length; i++) {
    if (cmd[i] === 'exec') out.push('exec', 'resume');
    else if (cmd[i] === '--sandbox') out.push('-c', `sandbox_mode=${JSON.stringify(cmd[++i])}`);
    else if (cmd[i] === '{prompt}') out.push(id, cmd[i]);
    else out.push(cmd[i]);
  }
  return out;
}

/** How a run starts its agent: its command line, where, and the CLI session it continues or starts.
 *  It resumes the hub's `resume` only when that session is still here and the run may work where it
 *  was made; otherwise it starts fresh, with a note saying why. */
async function sessionFor(agent, run, level) {
  const cmd = (level === 'edit' ? cfg.agents : cfg.chat)[agent];
  if (!cmd) throw new Error(`this run may use the KRNL OS tools only, and ${agent} has a command line of its own in ${CONFIG_PATH}, which cannot be held to that. Only the claude and codex presets take chat-only runs.`);
  const preset = cfg.presets[agent];
  const cwd = await resolveCwd(run, level);
  if (!preset) return { cmd, cwd, session: { resumed: false } };
  let note;
  const want = run.resume;
  if (want) {
    const id = typeof want.sessionId === 'string' && SESSION_ID.test(want.sessionId) ? want.sessionId : null;
    // An interactive session that has ended (KOB-15) names no folder: the CLI's own file says where it was made.
    const made = id && want.live ? await sessionCwd(preset, id) : want.cwd;
    const there = id && typeof made === 'string' ? await resumeCwd(made, level) : null;
    if (id && want.live && (await sessionOpen(id))) note = 'its session is still open on this device; started a fresh one';
    else if (!there || (run.cwd && there !== cwd)) note = 'its conversation was in a directory this run cannot use; started a fresh one';
    else if (!(await hasSession(preset, id))) note = 'its conversation is no longer on this device; started a fresh one';
    else return { cmd: preset === 'claude' ? [...cmd, '--resume', id] : codexResume(cmd, id), cwd: there, session: { preset, id, resumed: true } };
  }
  // A fresh Claude Code session is named up front; a fresh Codex session is found once it ends.
  const id = preset === 'claude' ? randomUUID() : null;
  return { cmd: id ? [...cmd, '--session-id', id] : cmd, cwd, session: { preset, id, resumed: false, note } };
}

// ------------------------------------------------------------ what a run said last

/** The longest answer the hub posts. */
const ANSWER_MAX = 20_000;
/** Of the words, how many the terminal must end with for a turn of Claude's to be over. */
const SEEN = 600;
const LISTEN_MS = 100;
const ANSWER_GRACE_MS = 5000;
const bare = (text) => text.replace(ANSI, '').replace(/\s/g, '');

/** What a file has gained past `from`, up to its last whole line, and where that ends. */
async function wholeLines(file, from) {
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
    const { size } = await fh.stat();
    if (size <= from) return null;
    const buf = Buffer.alloc(size - from);
    const { bytesRead } = await fh.read(buf, 0, buf.length, from);
    const end = buf.subarray(0, bytesRead).lastIndexOf(10) + 1;
    return end ? { text: buf.subarray(0, end).toString('utf8'), to: from + end } : null;
  } catch {
    return null;
  } finally {
    await fh?.close();
  }
}

/** Follows a run's session file for what its agent says at the end of its turn. The turn is over there a second or
 *  two before the process has closed, and the words are whole and plain, which the terminal's are not. `id` is the
 *  session the run uses, where that is known before it starts: Codex names its own. */
async function lastWords(preset, id, cwd, since) {
  // A resumed session's files, and how much of each the run found there: that is not its own.
  const files = new Map();
  if (id) for (const file of await sessionFiles(preset, id)) files.set(file, (await fs.promises.stat(file).catch(() => null))?.size ?? 0);
  let found = false; // the run has written to one of them, so no other is looked for
  let said = null; // the newest thing said: the message it is in, and its words
  let complete = false; // Codex has said that its turn is complete
  // Codex's id comes from what it printed, so its file must agree that it is this run's.
  const isOurs = async (file) => {
    if (preset === 'claude') return true;
    try {
      const { payload } = JSON.parse((await wholeLines(file, 0)).text.split('\n')[0]);
      return payload.id === id && payload.cwd === cwd;
    } catch {
      return false;
    }
  };
  const take = (line) => {
    if (preset === 'codex') {
      if (line?.type !== 'event_msg' || line.payload?.type !== 'task_complete') return;
      complete = true;
      const text = String(line.payload.last_agent_message ?? '').trim();
      said = text ? { text } : null;
      return;
    }
    // What its own helpers say to it is not said to anyone here.
    if (line?.type !== 'assistant' || line.isSidechain) return;
    const { id: message, content } = line.message ?? {};
    const text = (Array.isArray(content) ? content : []).filter((b) => b?.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n\n').trim();
    if (!text) return;
    // A message is a line for each of its blocks.
    if (message && said?.message === message) said.text += `\n\n${text}`;
    else said = { message, text };
  };
  const read = async (output) => {
    // At the top of what Codex prints, before anything anyone wrote.
    if (!id) id = /^session id: ([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\s*$/im.exec(output)?.[1] ?? null;
    if (!id) return;
    if (!found) for (const file of await sessionFiles(preset, id, since)) if (!files.has(file) && (await isOurs(file))) files.set(file, 0);
    for (const [file, from] of files) {
      const more = await wholeLines(file, from);
      if (!more) continue;
      files.set(file, more.to);
      found = true;
      for (const line of more.text.split('\n')) {
        try {
          take(JSON.parse(line));
        } catch {
          /* not a line of its own */
        }
      }
    }
  };
  return {
    /** What was said last, once the turn is over; or by a process that has `ended` well. */
    async look(output, ended = false) {
      await read(output);
      if (!said) return null;
      if (ended || preset === 'codex') return ended || complete ? said.text : null;
      // Claude's file does not say whether a hook, or work it left going, has it say more. It prints only what it
      // says last, once that is settled.
      return bare(output).endsWith(bare(said.text.slice(-SEEN))) ? said.text : null;
    },
  };
}

/** The words as they go to the hub: never the run's token or the device key, and no longer than it posts. */
const cleaned = (words, secrets) => secrets.reduce((text, s) => (typeof s === 'string' && s.length >= 8 ? text.split(s).join('[redacted]') : text), words).slice(0, ANSWER_MAX);

// ------------------------------------------------------------ the command line

const CMD_SAFE = /^[A-Za-z0-9_\-=+.,:@/\\]*$/;

/** argv for the child. `{prompt}` becomes exactly one element; with none, the
 *  prompt goes to stdin. On Windows a .cmd shim needs cmd.exe, so there the
 *  prompt always goes to stdin and the other arguments must be plain. */
function plan(cmd, prompt, agent) {
  // `{agent}` sits inside JSON in the claude preset; escape it for that.
  const args = cmd.map((a) => a.split('{agent}').join(JSON.stringify(agent).slice(1, -1)));
  const i = args.findIndex((a) => a.includes('{prompt}'));
  let stdin = null;
  if (i >= 0) args[i] = args[i].split('{prompt}').join(prompt);
  else stdin = prompt;
  const file = resolveCommand(args[0]);
  if (!file) throw new Error(`${args[0]} is not on this device's PATH; install it or give an absolute path in ${CONFIG_PATH}`);
  if (!(WIN && SHIM.test(file))) return { file, args: args.slice(1), stdin };
  const via = throughShim(file);
  if (via) return { file: via[0], args: [via[1], ...args.slice(1)], stdin };
  const rest = cmd.slice(1).filter((a) => !a.includes('{prompt}'));
  const unsafe = rest.filter((a) => !CMD_SAFE.test(a));
  if (unsafe.length) throw new Error(`${path.basename(file)} is a .cmd shim; these arguments cannot pass through cmd.exe safely: ${unsafe.join(' ')}`);
  const comspec = process.env.ComSpec || 'cmd.exe';
  return { file: comspec, args: ['/d', '/s', '/c', [`"${file}"`, ...rest.map((a) => `"${a}"`)].join(' ')], stdin: prompt, opts: { windowsVerbatimArguments: true } };
}

// ------------------------------------------------------------ keeping a run's processes together

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Run a fixed command (no shell) and collect its output; never throws. */
function quietly(file, args, timeout = 10_000) {
  return new Promise((resolve) => {
    let out = '';
    let p;
    try {
      p = spawn(file, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout });
    } catch {
      return resolve({ code: null, out });
    }
    p.stdout.on('data', (b) => (out += b));
    p.on('error', () => resolve({ code: null, out }));
    p.on('close', (code) => resolve({ code, out: out.trim() }));
  });
}

let scopes = null;
/** Says that a scope's command is to be handed on as written. From systemd 254 `systemd-run --scope`
 *  can put its arguments through systemd's own `$NAME` expansion, and newer ones do so unless told not
 *  to: `$$` became `$`, and a `$NAME` in a prompt became the runner's own environment value. */
const LITERAL_ARGS = '--expand-environment=no';
/** Whether this systemd-run takes LITERAL_ARGS. One that does not is older than the expansion. */
let takesLiteralArgs = false;
const scopeProbe = (literal) =>
  spawnSync('systemd-run', ['--user', '--scope', '--quiet', '--collect', ...(literal ? [LITERAL_ARGS] : []), '--', 'true'], { stdio: 'ignore', timeout: 15_000 }).status === 0;
/** Whether runs can get their own systemd scope here: Linux with a working `systemd-run --user`
 *  (ATLAS_RUNNER_SCOPE=0 turns it off). Asked once. */
function scopesWork() {
  if (scopes === null) {
    scopes = process.platform === 'linux' && process.env.ATLAS_RUNNER_SCOPE !== '0' && !!resolveCommand('systemd-run') && !!resolveCommand('systemctl') &&
      ((takesLiteralArgs = scopeProbe(true)) || scopeProbe(false));
    log(scopes ? 'runs get their own systemd scope' : `runs get their own ${WIN ? 'child process (nothing else is tracked on Windows)' : 'process group'}`);
  }
  return scopes;
}

// The helper reports both the target's own spawn and its outcome. The target keeps
// its streams attached to the runner, and the outcome never depends on the helper's signal handlers.
const SCOPED_EXEC = String.raw`
  const { createConnection } = require('node:net');
  const { spawn } = require('node:child_process');
  const [socket, file, ...args] = process.argv.slice(1);
  // The wrapper has to survive signals the target may choose to handle.
  for (const signal of ['SIGINT', 'SIGQUIT', 'SIGTERM']) process.on(signal, () => {});
  const hello = createConnection(socket);
  hello.on('error', () => { process.exitCode ||= 127; });
  hello.once('connect', () => {
    const refused = (error) => {
      hello.end('0' + JSON.stringify(error.message) + '\n');
      process.exitCode = 127;
    };
    let target;
    try { target = spawn(file, args, { stdio: 'inherit' }); }
    catch (error) { return refused(error); }
    target.once('error', refused);
    target.once('spawn', () => hello.write('1\n'));
    target.once('exit', (code, signal) => hello.end('E' + JSON.stringify([code, signal]) + '\n'));
  });
`;

async function execProof() {
  const dir = fs.mkdtempSync('/tmp/atlas-exec-');
  const file = path.join(dir, 'ready');
  let client;
  const server = createServer();
  let started, ended;
  const reply = new Promise((resolve) => { started = resolve; });
  const exited = new Promise((resolve) => { ended = resolve; });
  server.once('connection', (connection) => {
    client = connection;
    let buffer = '';
    connection.setEncoding('utf8');
    connection.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 4096) return connection.destroy();
      let lf;
      while ((lf = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, lf);
        buffer = buffer.slice(lf + 1);
        try {
          if (line === '1') started({ started: true });
          else if (line.startsWith('0')) started({ error: new Error(JSON.parse(line.slice(1))) });
          else if (line.startsWith('E')) {
            const [code, signal] = JSON.parse(line.slice(1));
            if ((Number.isInteger(code) && signal === null) || (code === null && typeof signal === 'string')) ended([code, signal]);
          }
        } catch {
          connection.destroy();
          break;
        }
      }
    });
    connection.on('error', () => {});
    connection.on('close', () => ended(null));
  });
  const close = () => {
    client?.destroy();
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  try {
    await new Promise((resolve, reject) => server.once('error', reject).listen(file, resolve));
    return { file, reply, exited, close };
  } catch (e) {
    close();
    throw e;
  }
}

const scopeStatus = async (unit) => (await quietly('systemctl', ['--user', 'is-active', unit])).out;

async function cleanupGone(scope, container) {
  // Older records can identify a scope by name. A bare group, including a PTY session's
  // leading group, cannot prove that everything the run started is gone.
  if (!scope || (container && container !== 'scope')) return false;
  const state = await scopeStatus(scope);
  if (state !== 'active') return state === 'inactive';
  await quietly('systemctl', ['--user', 'stop', scope]);
  return (await scopeStatus(scope)) === 'inactive';
}

/** How a run's processes are started, signalled and found again. `alive()` is true while anything the
 *  run started may still be going, and true when that cannot be told (so the run is not let go of). */
function boxFor(run, p) {
  if (scopesWork()) {
    const unit = `atlas-run-${scratchName(run.id)}.scope`;
    return {
      file: 'systemd-run',
      args: ['--user', '--scope', '--quiet', '--collect', ...(takesLiteralArgs ? [LITERAL_ARGS] : []), `--unit=${unit}`, '--', p.file, ...p.args],
      opts: {},
      unit,
      what: unit,
      alive: async () => (await scopeStatus(unit)) !== 'inactive',
      signal: (sig) => {
        void quietly('systemctl', ['--user', 'kill', `--signal=${sig}`, unit]);
        return true;
      },
    };
  }
  if (WIN) return { file: p.file, args: p.args, opts: {}, what: 'its process', alive: async () => false, signal: () => false };
  // detached: the child leads a new process group (and session), and the whole group is signalled.
  const box = {
    file: p.file,
    args: p.args,
    opts: { detached: true },
    what: 'its process group',
    child: null,
    gone: false,
    alive: async () => {
      if (box.gone) return false;
      if (!box.child?.pid) return true;
      try {
        process.kill(-box.child.pid, 0);
        return true;
      } catch (e) {
        if (e.code === 'ESRCH') box.gone = true;
        return !box.gone;
      }
    },
    // libuv can reap several children before it delivers their exit callbacks. Check once
    // it has returned to the loop, then signal synchronously while the leader still owns its id.
    signal: (sig) => new Promise((resolve) => setImmediate(() => {
      const leader = box.child;
      if (box.gone || !leader?.pid || leader.exitCode !== null || leader.signalCode !== null) return resolve(false);
      try {
        resolve(process.kill(-leader.pid, sig));
      } catch {
        resolve(false);
      }
    })),
  };
  return box;
}

/** After a held run's child exits, or a run is stopped: wait a little for what is left, then stop it. True once all of it is gone. */
async function reap(box) {
  for (const [wait, sig] of [[LEFT_GRACE_MS, 'SIGTERM'], [KILL_GRACE_MS, 'SIGKILL'], [5000, null]]) {
    for (const until = Date.now() + wait; Date.now() < until; await sleep(200)) if (!(await box.alive())) return true;
    if (!sig) break;
    if (!(await box.signal(sig))) {
      say(`ownership of ${box.what} could not be verified`);
      break;
    }
    say(`stopping what is left in ${box.what} (${sig})`);
  }
  return !(await box.alive());
}

// ------------------------------------------------------------ runs

const ANSI = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;
// A run's output is shown to everyone who may see the run, so the run's token and the device key never go up in it,
// however the agent came to print them (KOB-401). Whole values only, once the escape codes are out of the way.
const tailOf = (ring, secrets = []) => {
  let clean = ring.replace(ANSI, '').replace(/\r(?!\n)/g, '\n').replace(/\u0000/g, '');
  for (const s of secrets) if (typeof s === 'string' && s.length >= 8) clean = clean.split(s).join('[redacted]');
  clean = clean.trimEnd();
  return clean.length > TAIL_BYTES ? '…' + clean.slice(-TAIL_BYTES) : clean;
};

const active = new Map(); // runId -> entry
const starting = new Map(); // run id -> cancellation while claiming or starting
let reporting = 0; // how runs ended, still being sent
let stopping = false;

// A launch record belongs to one configuration and one claim. It is durable before the command
// can start. Only a known scope can be inspected after restart; a bare PID is never proof.
const STATE_DIR = path.join(path.dirname(CONFIG_PATH), `.${path.basename(CONFIG_PATH)}.krnld`);
const LAUNCHES = path.join(STATE_DIR, 'launches');
const REPORTS = path.join(STATE_DIR, 'reports');
const launchName = (id, nonce) => `${scratchName(id)}.${scratchName(nonce)}.json`;

function syncDir(dir) {
  if (WIN) return;
  const fd = fs.openSync(dir, 'r');
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function privateStateDir(folder, make) {
  for (const dir of folder === STATE_DIR ? [STATE_DIR] : [STATE_DIR, folder]) {
    if (make) {
      try {
        fs.mkdirSync(dir, { mode: 0o700 });
      } catch (e) {
        if (e.code !== 'EEXIST') throw e;
      }
    }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || (!WIN && (st.uid !== process.geteuid() || st.mode & 0o077))) throw new Error('runner state needs a private directory');
    if (make) syncDir(path.dirname(dir));
  }
  return folder;
}

function writePrivateState(file, value) {
  const text = JSON.stringify(value);
  const tmp = `${file}.${randomUUID()}.tmp`;
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
    syncDir(path.dirname(file));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return text;
}

function linuxProcessIdentity(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const boot = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim();
    return ticks && boot ? `linux:${boot}:${ticks}` : null;
  } catch {
    return null;
  }
}

function ownProcessIdentity() {
  if (process.platform === 'linux') return linuxProcessIdentity(process.pid);
  if (process.platform === 'darwin') {
    const result = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 1000 });
    if (result.status === 0 && result.stdout.trim()) return `darwin:${result.stdout.trim()}`;
  }
  return null;
}

let ownerIdentity;
async function runnerStillOwns(owner, identity) {
  try {
    process.kill(owner, 0);
  } catch (e) {
    return e.code !== 'ESRCH';
  }
  if (!identity) return true; // Older records cannot distinguish an owner from a reused PID.
  let actual = null;
  if (process.platform === 'linux') actual = linuxProcessIdentity(owner);
  if (process.platform === 'darwin') {
    const { code, out } = await quietly('/bin/ps', ['-p', String(owner), '-o', 'lstart='], 1000);
    if (code === 0 && out) actual = `darwin:${out}`;
  }
  return !actual || actual === identity;
}

function rememberLaunch(id, nonce, scope, cleanup) {
  const file = path.join(privateStateDir(LAUNCHES, true), launchName(id, nonce));
  writePrivateState(file, { id, nonce, scope: scope ?? null, container: scope ? 'scope' : WIN ? 'process' : 'group', owner: process.pid, ownerIdentity: ownerIdentity ??= ownProcessIdentity(), url: cfg.url, device: cfg.device, cleanup });
  return file;
}

function forgetLaunch(file) {
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    say('could not remove a completed launch record');
  }
}

const RECOVERY_BATCH = 8;
let launchEntries = null;
let recovering = null;

function recoverPendingLaunches() {
  if (recovering || stopping) return;
  recovering = recoverLaunches()
    .catch(() => say('could not read launch records; unresolved runs remain held'))
    .finally(() => { recovering = null; });
}

async function recoverLaunches() {
  if (!launchEntries) {
    try {
      launchEntries = fs.opendirSync(privateStateDir(LAUNCHES, false));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return;
    }
  }
  for (let examined = 0; examined < RECOVERY_BATCH && !stopping; examined++) {
    const entry = launchEntries.readSync();
    if (!entry) {
      launchEntries.closeSync();
      launchEntries = null;
      break;
    }
    if (!entry.isFile() || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.json$/.test(entry.name)) continue;
    const file = path.join(LAUNCHES, entry.name);
    try {
      const record = JSON.parse(fs.readFileSync(file, 'utf8'));
      const { id, nonce, owner, scope } = record;
      if (record.url !== cfg.url || record.device !== cfg.device || typeof id !== 'string' || typeof nonce !== 'string' ||
        launchName(id, nonce) !== entry.name || !Number.isSafeInteger(owner) || owner <= 0 ||
        (scope !== null && scope !== `atlas-run-${scratchName(id)}.scope`)) continue;
      if (await runnerStillOwns(owner, record.ownerIdentity)) continue;
      const { status, exit, tail, session, release } = record.cleanup?.report ?? {};
      if (['done', 'failed', 'cancelled'].includes(status) && typeof release === 'string' && release &&
        await cleanupGone(scope, record.container)) {
        const reply = await api('run_update', { id, nonce, status, exit, tail, session, release });
        if (typeof reply?.status === 'string') forgetLaunch(file);
        continue;
      }
      const liveScope = scope && await scopeStatus(scope) === 'active';
      const reason = liveScope ? 'runner restarted while its scope is still active' : 'runner restarted; its processes could not be accounted for';
      const result = await api('run_update', { id, nonce, recover: true, tail: `[atlas-runner] ${reason}. The run is held.` });
      if (result?.held === false) forgetLaunch(file);
      else say(`run ${id}: ${reason}. The run is held.`);
    } catch (e) {
      if (e.status === 404) forgetLaunch(file);
      else say('a launch record could not be reconciled; the run stays held');
    }
  }
}

function keepReport(id, reportArgs) {
  try {
    const file = path.join(privateStateDir(REPORTS, true), `${scratchName(id)}.json`);
    const text = writePrivateState(file, { url: cfg.url, device: cfg.device, id, report: reportArgs });
    return { file, text };
  } catch {
    say(`could not keep the report of run ${id} until it is sent`);
    return null;
  }
}

function forgetReport(kept) {
  if (!kept) return;
  try {
    if (fs.readFileSync(kept.file, 'utf8') === kept.text) fs.unlinkSync(kept.file);
  } catch (e) {
    if (e.code !== 'ENOENT') log('could not remove a sent report');
  }
}

let reportEntries = null;
let replayingReports = null;

function replaySavedReports() {
  if (replayingReports || stopping) return;
  replayingReports = resendReports()
    .catch(() => say('could not read unsent reports'))
    .finally(() => { replayingReports = null; });
}

async function resendReports() {
  if (!reportEntries) {
    try {
      reportEntries = fs.opendirSync(privateStateDir(REPORTS, false));
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      return;
    }
  }
  for (let examined = 0; examined < RECOVERY_BATCH && !stopping; examined++) {
    const entry = reportEntries.readSync();
    if (!entry) {
      reportEntries.closeSync();
      reportEntries = null;
      break;
    }
    if (!entry.isFile() || !/^[A-Za-z0-9_-]+\.json$/.test(entry.name)) continue;
    const file = path.join(REPORTS, entry.name);
    let text, kept;
    try {
      text = fs.readFileSync(file, 'utf8');
      kept = JSON.parse(text);
    } catch {
      say('could not read a saved run report');
      continue;
    }
    if (kept?.url !== cfg.url || kept.device !== cfg.device ||
      typeof kept.id !== 'string' || `${scratchName(kept.id)}.json` !== entry.name ||
      typeof kept.report?.nonce !== 'string' || !kept.report.nonce) continue;
    if (active.has(kept.id) || starting.has(kept.id)) continue;
    try {
      await api('run_update', { ...kept.report, id: kept.id });
      forgetReport({ file, text });
    } catch (e) {
      if (e.status === 401) return;
      if (e.status && e.status < 500 && e.status !== 429) {
        say(`could not replay the last report of run ${kept.id}: ${e.message}`);
        forgetReport({ file, text });
      }
    }
  }
}

async function report(runId, args, kept) {
  reporting++;
  try {
    for (let delay = 2000; ; delay = Math.min(delay * 2, 60_000)) {
      try {
        const answer = await api('run_update', { ...args, id: runId });
        forgetReport(kept);
        return answer;
      } catch (e) {
        // A lost report is a run stuck "running" forever; keep trying unless the hub says no.
        if (e.status && e.status < 500 && e.status !== 429) {
          if (e.status !== 401) forgetReport(kept);
          return say(`could not report run ${runId}: ${e.message}`);
        }
        log(`report failed (${e.message}); retrying in ${delay / 1000}s`);
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  } finally {
    reporting--;
    void kitWhenIdle(); // a kit update waiting for the runs to end goes ahead once their ends are sent
  }
}

/** Start a claimed run. `started` is called once it is in `active` (or refused). `claim` is what
 *  run_claim returned: the run's own token for the child and, for a held run (someone else's), the
 *  release secret for the last report; a hub that does not issue them returns neither. */
async function launch(run, started, claim, pending) {
  // Held: the device is narrowed to this run until its last report lets go, so nothing it started may outlive that.
  const held = !!claim.release;
  let launchFile;
  const finalReport = async (args, letGo = true) => {
    const reportArgs = { ...args, nonce: claim.nonce, ...(letGo && held ? { release: claim.release } : {}) };
    const answer = await report(run.id, reportArgs, keepReport(run.id, reportArgs));
    if (answer && letGo) forgetLaunch(launchFile);
    return answer;
  };
  // A named agent (Scout) runs as one of this device's agents (claude-code@macbook).
  const agent = MINE[run.via || run.agent];
  // How far it reaches: a claim that does not say edit (a hub from before levels) is chat.
  const level = claim.level === 'edit' ? 'edit' : 'chat';
  let cwd, p, session;
  try {
    let cmd;
    ({ cmd, cwd, session } = await sessionFor(agent, run, level));
    p = plan(cmd, run.prompt, run.agent);
  } catch (e) {
    started();
    say(`run ${run.id} refused: ${e.message}`);
    return finalReport({ status: 'failed', tail: `[atlas-runner] ${e.message}` });
  }
  const env = { ...process.env, ATLAS_AGENT: run.agent, ATLAS_URL: cfg.url, ATLAS_RUN_ID: run.id, ATLAS_RUN_LEVEL: level };
  // The run's own token, not the device key; only a hub that issues none gets the key.
  if (claim.token) {
    env.ATLAS_RUN_TOKEN = claim.token;
    delete env.ATLAS_KEY;
  } else env.ATLAS_KEY = cfg.key;
  const box = boxFor(run, p);
  try {
    launchFile = rememberLaunch(run.id, claim.nonce, box.unit);
  } catch {
    started();
    return finalReport({ status: 'failed', tail: '[atlas-runner] could not keep its launch record' });
  }
  // Only this reply lets this claim execute. A missing reply can mean the hub committed the
  // authorisation. Another request could already have won it, so leave the claim held.
  const permit = await api('run_update', { id: run.id, nonce: claim.nonce, launch: true }).catch(() => null);
  if (permit?.cancelled === true) {
    forgetLaunch(launchFile);
    started();
    say(`run ${run.id}: cancelled before its runner started it`);
    void kitWhenIdle();
    return;
  }
  if (permit?.launched !== true) {
    started();
    say(`run ${run.id} held: launch authorisation was not confirmed`);
    return;
  }
  if (pending.cancelled || stopping) {
    started();
    return finalReport(pending.cancelled
      ? { status: 'cancelled', tail: '[atlas-runner] cancelled' }
      : { status: 'failed', tail: '[atlas-runner] runner stopped' });
  }
  let child, proof;
  // A chat run whose last words the hub posts: they are heard as soon as its turn is over.
  const words = run.answer && session.preset ? await lastWords(session.preset, session.id, cwd, Date.now() - 1000) : null;
  try {
    if (box.unit) proof = await execProof();
    if (pending.cancelled || stopping) {
      proof?.close();
      started();
      return finalReport(pending.cancelled
        ? { status: 'cancelled', tail: '[atlas-runner] cancelled' }
        : { status: 'failed', tail: '[atlas-runner] runner stopped' });
    }
    const args = proof
      ? [...box.args.slice(0, -(p.args.length + 1)), process.execPath, '-e', SCOPED_EXEC, '--', proof.file, p.file, ...p.args]
      : box.args;
    child = spawn(box.file, args, { cwd, env, shell: false, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...(p.opts || {}), ...box.opts });
  } catch (e) {
    proof?.close();
    started();
    return finalReport({ status: 'failed', tail: `[atlas-runner] could not start ${p.file}: ${e.message}` });
  }
  box.child = child;
  const entry = { run, child, box, held, cwd, session, secrets: [claim.token, cfg.key], ring: session.note ? `[atlas-runner] ${session.note}\n` : '', lastTail: '', killed: null, done: false, started: Date.now(), lastSent: Date.now() };
  active.set(run.id, entry);
  started();
  const closed = new Promise((resolve) => child.once('close', resolve));
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve([code, signal])));
  const spawned = new Promise((resolve) => child.once('spawn', () => resolve({ started: true })));
  const failed = new Promise((resolve) => child.on('error', (error) => {
    if (child.pid === undefined) resolve({ error });
    else log(`run ${run.id}: ${error.message}`);
  }));
  const unknown = { error: new Error('target startup could not be confirmed'), uncertain: true };
  const deadline = AbortSignal.timeout(10_000);
  const expired = new Promise((resolve) => deadline.addEventListener('abort', () => resolve(unknown), { once: true }));
  const soak = (b) => {
    entry.ring = (entry.ring + b.toString('utf8')).slice(-RING_BYTES);
    if (VERBOSE) process.stderr.write(b);
  };
  child.stdout.on('data', soak);
  child.stderr.on('data', soak);
  child.stdin.on('error', () => {});
  if (p.stdin !== null) child.stdin.end(p.stdin, 'utf8');
  else child.stdin.end();

  const outcome = await Promise.race(proof
    ? [proof.reply, failed, exited.then(async () => Promise.race([proof.reply, sleep(250).then(() => unknown)])), expired]
    : [spawned, failed, expired]);
  // Sent while the process closes, so that whoever asked need not wait for that. What could not be sent goes with
  // the last report.
  let heard = false;
  const listen = async () => {
    for (;;) {
      await sleep(LISTEN_MS);
      const over = entry.done;
      const said = await words.look(entry.ring);
      if (entry.killed || (!said && over)) return;
      if (!said) continue;
      return api('run_update', { id: run.id, nonce: claim.nonce, answer: cleaned(said, entry.secrets) }).then(
        () => (heard = true),
        (e) => log(`answer: ${e.message}`),
      );
    }
  };
  const listening = words && outcome.started ? listen().catch((e) => log(`answer: ${e.message}`)) : null;
  if (outcome.started) say(`▸ ${run.agent} started ${level === 'chat' ? 'chat-only ' : ''}run ${run.id} in ${cwd}`);

  // New output goes up as it comes; with none, a bare heartbeat says the run is still going.
  const end = async (code, signal, err, uncertainty) => {
    if (entry.done) return;
    entry.done = true;
    clearInterval(entry.tailTimer);
    clearTimeout(entry.timeout);
    // Output still in the pipes; something the child left going may hold them open, so not for long.
    if (!err) await Promise.race([closed, sleep(1000)]);
    // An exit after resuming ends this run. The CLI's output and a hub reply about recorded
    // writes cannot establish whether the command already did work.
    // The session it used, for the next run in its conversation: a fresh Codex run's is found now.
    if (!err && session.preset === 'codex' && !session.id) {
      const taken = new Set([...active.values()].filter((e) => e !== entry).map((e) => e.session?.id));
      session.id = await codexSessionOf(cwd, entry.started - 1000, run.prompt, taken);
    }
    const kept = !err && session.id && (session.resumed || (await hasSession(session.preset, session.id))) ? { session: { id: session.id, cwd } } : {};
    await touchScratch(cwd);
    const tail = tailOf(entry.ring, entry.secrets);
    const note = (t) => (tail ? `${tail}\n[atlas-runner] ${t}` : `[atlas-runner] ${t}`);
    let status, exit, out;
    if (err) [status, out] = ['failed', note(`could not start: ${err.message}`)];
    else if (entry.killed === 'stopped') [status, out] = ['failed', note('runner stopped')];
    else if (entry.killed === 'timeout') [status, out] = ['failed', note(`timed out after ${cfg.timeoutMinutes} minute(s)`)];
    else if (entry.killed === 'cancelled') [status, out] = ['cancelled', note('cancelled')];
    else if (typeof code === 'number') [status, exit, out] = [code === 0 ? 'done' : 'failed', code, tail];
    else [status, out] = ['failed', note(`killed by ${signal}`)];
    // Words on their way are waited for. Sent again they would do no harm: the hub posts one answer.
    if (listening) {
      let late;
      await Promise.race([listening, new Promise((resolve) => (late = setTimeout(resolve, ANSWER_GRACE_MS)))]);
      clearTimeout(late);
    }
    const unsaid = listening && !heard && !entry.killed ? await words.look(entry.ring, status === 'done') : null;
    if (unsaid) kept.answer = cleaned(unsaid, entry.secrets);
    say(`■ ${run.agent} run ${run.id}: ${status}${exit !== undefined ? ` (exit ${exit})` : ''} after ${Math.round((Date.now() - entry.started) / 1000)}s`);
    try {
      const ended = { status, exit, tail: out, ...kept };
      if (uncertainty) return await finalReport({ ...ended, retain: true, tail: note(uncertainty) }, false);
      if (err) return await finalReport(ended);
      const unverified = async () => {
        const message = 'could not verify that every process stopped. The run is held.';
        say(`run ${run.id}: ${message}`);
        await finalReport({ ...ended, retain: true, tail: out ? `${out}\n[atlas-runner] ${message}` : note(message) }, false);
      };
      if (!box.unit && (held || entry.killed)) {
        await Promise.all([unverified(), reap(box)]);
        return;
      }
      if (!(await box.alive())) return await finalReport(ended);
      // The owner's own run (or one from a hub that holds none) ends now, and what it started keeps going
      // (a dev server the owner asked for), unless the run was stopped: cancelled, timed out or the runner stopping.
      if (!held && !entry.killed) {
        say(`run ${run.id} left processes going in ${box.what}; they keep running`);
        return await finalReport(ended);
      }
      if (!held) {
        if (await reap(box)) await finalReport(ended);
        else await unverified();
        return;
      }
      // The child is gone but something it started is not. The run ends now (its token stops working);
      // the device stays held to it until all of that is gone too.
      say(`run ${run.id} left processes going in ${box.what}; letting go of it once they end`);
      try {
        rememberLaunch(run.id, claim.nonce, box.unit, {
          report: { ...ended, release: claim.release },
        });
      } catch {
        say(`run ${run.id}: could not keep its pending release; the run stays held`);
        return await finalReport({ ...ended, tail: note('could not keep its pending release; the run stays held') }, false);
      }
      const first = finalReport(ended, false);
      const gone = await reap(box);
      await first;
      if (gone) return await finalReport(ended);
      say(`run ${run.id}: could not stop everything in ${box.what}, so it is not let go of; its device stays narrowed until its owner releases it on the Agents page`);
    } finally {
      clearTimeout(entry.killTimer);
      if (active.get(run.id) === entry) active.delete(run.id);
      void kitWhenIdle();
    }
  };
  if (outcome.error) {
    proof?.close();
    if (outcome.uncertain) terminate(entry, 'stopped');
    await end(null, null, outcome.error, outcome.uncertain && 'target startup could not be confirmed. The run is held.');
    return;
  }
  entry.tailTimer = setInterval(() => {
    const tail = tailOf(entry.ring, entry.secrets);
    const fresh = tail && tail !== entry.lastTail;
    if (!fresh && Date.now() - entry.lastSent < RUN_BEAT_MS) return;
    if (fresh) entry.lastTail = tail;
    entry.lastSent = Date.now();
    api('run_update', { id: run.id, nonce: claim.nonce, ...(fresh ? { tail } : {}) })
      // Atlas answers a heartbeat with the run's status: a stopped run's process is stopped too, even when
      // the cycle's list of cancellations missed it.
      .then((reply) => {
        if (reply?.status === 'cancelled') terminate(entry, 'cancelled');
      })
      .catch((e) => log(`${fresh ? 'tail' : 'heartbeat'}: ${e.message}`));
  }, Math.min(TAIL_MS, RUN_BEAT_MS));
  entry.timeout = setTimeout(() => terminate(entry, 'timeout'), cfg.timeoutMinutes * 60_000);
  const result = proof
    ? await Promise.race([proof.exited, exited.then(() => Promise.race([proof.exited, sleep(250).then(() => null)]))])
    : await exited;
  proof?.close();
  if (!result && !entry.killed) {
    terminate(entry, 'stopped');
    return end(null, null, null, 'target exit could not be confirmed. The run is held.');
  }
  const [code, signal] = result ?? [null, null];
  await end(code, signal);
}

/** Stop a run: everything it started, not just the child. Once an unheld run's child has exited the
 *  run is over, and what it left going is not the runner's to stop (a cancel or shutdown leaves it). */
function terminate(entry, why) {
  if (entry.killed || (entry.done && !entry.held)) return;
  entry.killed = why;
  const kill = (sig) => {
    try {
      void entry.box.signal(sig);
      if (!entry.box.opts.detached && !entry.done) entry.child.kill(sig);
    } catch {
      /* gone */
    }
  };
  kill('SIGTERM');
  entry.killTimer = setTimeout(() => kill('SIGKILL'), KILL_GRACE_MS);
}

function cancelRuns(ids) {
  let found = false;
  for (const id of ids) {
    const pending = starting.get(id);
    if (pending) pending.cancelled = true;
    const entry = active.get(id);
    if (entry) terminate(entry, 'cancelled');
    if (pending || entry) found = true;
  }
  return found;
}

/** The runs the live subscription last named that may be claimed without a poll. */
let named = [];
/** How long a poll waits for the runs claimed just before it to be off. */
const OFF_WITHIN_MS = 2000;
const isFull = () => stopping || applying || pendingKit?.pressed || active.size + starting.size >= cfg.maxConcurrent;
/** Whose last words this runner can read, so that the hub may post them as the answer in the thread. */
const answers = Object.keys(MINE).filter((name) => cfg.presets[MINE[name]]);

/** Claim a run and start it. `known` is the run as a poll gave it, if one did. The claim gives it as it is then: a
 *  message may have joined it since. An older hub's does not. */
async function take(id, known) {
  const pending = { cancelled: false };
  // Settled once it has started, or will not.
  pending.off = new Promise((resolve) => (pending.isOff = resolve));
  starting.set(id, pending);
  let claim = {};
  let run;
  try {
    claim = await claimRun(id);
    run = claim.run?.id === id && MINE[claim.run.via || claim.run.agent] ? claim.run : known;
  } finally {
    // One it cannot start is given out again by the hub.
    if (!claim.won || !run) starting.delete(id);
  }
  if (claim.won && run) void launch(run, () => (starting.delete(id), pending.isOff()), claim, pending);
}

/** Claims the runs the live subscription named, which starts them a round trip sooner. The poll after it takes what
 *  this could not. */
async function takeNamed() {
  const ids = named;
  named = [];
  const off = [];
  for (const id of ids) {
    if (isFull()) break;
    if (active.has(id) || starting.has(id)) continue;
    await take(id).catch((e) => log(`run ${id} not claimed: ${e.message}`));
    off.push(starting.get(id)?.off);
  }
  if (!off.length) return;
  // The connection that is open is for their permits to start. The poll can wait: on a connection of its own a permit
  // would come some round trips later.
  let late;
  await Promise.race([Promise.all(off), new Promise((resolve) => (late = setTimeout(resolve, OFF_WITHIN_MS)))]);
  clearTimeout(late);
}

async function cycle() {
  await takeNamed();
  // sealed: this runner holds its runs (an older hub ignores it), so it may be handed other people's. levels: it keeps a
  // chat run to the KRNL OS tools, so it may be handed one. projects: whether edit runs have a projects folder here.
  const projects = Object.values(projectDirs()).some((d) => fs.existsSync(path.resolve(expandHome(d))));
  const r = await api('runner_poll', { device: cfg.device, agents: Object.keys(MINE), kit: KIT ?? undefined, platform: process.platform, sealed: true, levels: true, authorize: true, projects, answers });
  updateRequested(r.update);
  cancelRuns(r.cancelled);
  for (const run of r.runs) {
    // While a kit someone asked for waits for the running work to end, new runs wait in the queue.
    if (isFull()) break;
    if (active.has(run.id) || starting.has(run.id) || !MINE[run.via || run.agent]) continue;
    await take(run.id, run);
  }
}

// ------------------------------------------------------------ claims

// A claim's answer can be lost after the hub has won the run for us. So each claim is sent with a nonce that is
// written to CLAIMS_PATH first, and when the answer is lost the same nonce is sent again: the hub returns the same
// win with the same token, and the child launches once, from the answer that arrives. Only one claim is in flight
// at a time, so the file holds at most one. A runner that dies in between leaves the run to the hub's sweep
// (releaseUnstarted in convex/agentApi.ts): nothing had started, so nothing is lost by that.
const CLAIMS_PATH = path.join(path.dirname(CONFIG_PATH), 'claims.json');
const CLAIM_TRIES = 4;
const CLAIM_RETRY_MS = Number(process.env.ATLAS_RUNNER_RETRY_MS) || 1000;

function rememberClaim(id, nonce) {
  writePrivateState(CLAIMS_PATH, { id, nonce, at: Date.now() });
}
const forgetClaim = () => fs.rmSync(CLAIMS_PATH, { force: true });

// A claim left by a runner that stopped before its answer came back: that run is for the hub's sweep to release.
if (fs.existsSync(CLAIMS_PATH)) {
  say('a claim was left unanswered when the runner last stopped; the hub releases the run if it never started');
  forgetClaim();
}

/** Claim a run. An answer that never came (no response, a dropped connection, a server error) is asked again with
 *  the same nonce, up to CLAIM_TRIES times. A refusal (other 4xx) is final, and throws. */
async function claimRun(id) {
  const nonce = randomUUID();
  rememberClaim(id, nonce);
  try {
    for (let tries = 1; ; tries++) {
      try {
        // hold: the hub returns the run's token and a release secret (an older hub ignores it and returns neither).
        // run: the hub returns the run too, as it is then.
        const claim = await api('run_claim', { id, device: cfg.device, runner: RUNNER_ID, hold: true, levels: true, nonce, authorize: true, run: true, answers });
        return { ...claim, nonce };
      } catch (e) {
        const refused = e.status && e.status < 500 && e.status !== 429;
        if (refused || tries >= CLAIM_TRIES) throw e;
        log(`claim of ${id} not answered (${e.message}); asking again`);
        await sleep(CLAIM_RETRY_MS * tries);
      }
    }
  } finally {
    forgetClaim();
  }
}

// ------------------------------------------------------------ kit updates

const KIT = kit?.localKitVersion() ?? null;
// Only an installed kit (~/.atlas) updates itself, never a checkout the runner is started from.
const KIT_ON = !!kit && !ONCE && kit.selfUpdating();
const KIT_EVERY_MS = 6 * 3_600_000;
const KIT_RETRY_MS = 5 * 60_000; // after a failed update (often a newer deploy landing mid-download)
const KIT_RETRIES = 3;
// A negative timestamp marks a pending press. Positive timestamps are handled, including markers
// already written by older kits. A restart resumes a pending press even if the hub is unreachable.
const REQUEST_FILE = kit ? path.join(kit.KIT_DIR, 'kit-request') : null;
let savedRequest = 0;
try {
  const at = Number(fs.readFileSync(REQUEST_FILE, 'utf8'));
  if (Number.isFinite(at)) savedRequest = at;
} catch {
  /* no request on disk yet */
}
let pendingKit = null; // { manifest, pressed }: a verified kit waiting for the runs to end
let applying = false;
let checking = false;
let checkAgain = null; // a check asked for while one was running
let retries = 0;
let retryTimer = null;
let unsavedRequest = 0;
let requestSaveTimer = null;
let acknowledgementTimer = null;

const requestGeneration = () => Math.max(Math.abs(savedRequest), unsavedRequest);

/** Look for a newer signed kit. `mode` is 'scheduled' (applies only with autoUpdate), 'pressed'
 *  (someone pressed Update: applies, and new runs wait for it) or 'retry' (applies). */
async function checkKit(why, mode) {
  if (!KIT_ON || stopping || (mode !== 'pressed' && savedRequest < 0)) return;
  if (checking) return void (checkAgain = checkAgain === 'pressed' ? checkAgain : mode);
  checking = true;
  const generation = requestGeneration();
  const request = mode === 'pressed' && savedRequest < 0 ? -savedRequest : 0;
  const apply = mode !== 'scheduled' || cfg.autoUpdate;
  try {
    const r = await kit.checkForUpdate(cfg);
    if (requestGeneration() !== generation) return;
    if (!r.available) {
      retries = 0;
      pendingKit = null;
      acknowledgeRequest(request);
      return log(`kit ${r.current} is current (${why})`);
    }
    if (!apply) return say(`kit ${r.latest} is available (this is ${r.current ?? 'an unversioned kit'}); autoUpdate is off, so it waits for Update in KRNL OS`);
    const busy = active.size + starting.size + reporting;
    say(`kit ${r.latest} is available (${why}); updating from ${r.current ?? 'an unversioned kit'}${busy ? ` once the running work ends${mode === 'pressed' ? '; new runs wait until then' : ''}` : ''}`);
    pendingKit = { manifest: r.manifest, generation, pressed: mode === 'pressed' || !!pendingKit?.pressed, request: request || pendingKit?.request };
  } catch (e) {
    if (requestGeneration() !== generation) return;
    say(`kit update check failed (${e.message}); the current kit stays`);
    if (request > 0 && savedRequest === -request) pendingKit = null;
    if (apply) retryKit(mode, undefined, request);
  } finally {
    checking = false;
    if (checkAgain !== null) {
      const again = checkAgain;
      checkAgain = null;
      void checkKit('asked again', again);
    } else {
      void kitWhenIdle();
    }
  }
}

/** Try a failed update again in a few minutes, a few times, before leaving it to the 6-hourly check. */
function retryKit(mode, apply = () => void checkKit(`retry ${retries}`, mode === 'pressed' ? 'pressed' : 'retry'), request) {
  clearTimeout(retryTimer);
  if (retries >= KIT_RETRIES) {
    retries = 0;
    pendingKit = null; // and new runs are claimed again
    acknowledgeRequest(request);
    return say('kit update: giving up until the next scheduled check');
  }
  retries++;
  say(`kit update: trying again in ${KIT_RETRY_MS / 60_000} minutes`);
  retryTimer = setTimeout(apply, KIT_RETRY_MS);
}

/** Apply a waiting kit if nothing is running, then restart on the new code. */
async function kitWhenIdle() {
  if (!pendingKit || checking || applying || stopping || active.size || starting.size || reporting) return;
  if (!pendingKit.partial && pendingKit.generation !== requestGeneration()) return;
  if (!pendingKit.partial && (unsavedRequest > 0 || (savedRequest < 0 && pendingKit.request !== -savedRequest))) return;
  const waiting = pendingKit;
  pendingKit = null;
  applying = true;
  try {
    const result = await kit.applyUpdate(cfg, waiting.manifest, {
      beforeCommit: () => !stopping && waiting.generation === requestGeneration(),
    });
    if (result?.superseded) {
      applying = false;
      void kitWhenIdle();
      return;
    }
  } catch (e) {
    applying = false;
    say(`kit update failed (${e.message}); the current kit stays`);
    // A swap that stopped part way is finished from its journal, with no download, so keep the kit.
    if (e.partial) {
      pendingKit ??= { ...waiting, partial: true };
      return retryKit('retry', () => {
        pendingKit ??= { ...waiting, partial: true };
        void kitWhenIdle();
      }, waiting.request);
    }
    if (waiting.generation !== requestGeneration()) {
      void kitWhenIdle();
      return;
    }
    return retryKit(waiting.pressed ? 'pressed' : 'retry', undefined, waiting.request);
  }
  acknowledgeRequest(waiting.request);
  stopping = true;
  say(`kit updated to ${waiting.manifest.version}; restarting on the new code`);
  restartOnNewCode();
}

/** Exit so the new code starts. systemd, launchd and setup.ps1's loop (ATLAS_RUNNER_LOOP) start
 *  the runner again on exit code 75. A Windows task made by an older setup.ps1 would not, so
 *  there the runner starts its replacement itself and exits 0, which nothing restarts: one runner. */
function restartOnNewCode() {
  if (WIN && !process.env.ATLAS_RUNNER_LOOP) {
    try {
      const out = fs.openSync(path.join(kit.KIT_DIR, 'runner.log'), 'a');
      const me = fileURLToPath(import.meta.url);
      spawn(process.execPath, [me, ...argv], { detached: true, stdio: ['ignore', out, out], windowsHide: true, env: { ...process.env, ATLAS_RUNNER_REPLACES: String(process.pid) } }).unref();
      process.exit(0);
    } catch (e) {
      say(`could not start the new runner (${e.message})`);
    }
  }
  process.exit(kit.RESTART_CODE);
}

/** Someone pressed Update in Atlas (agents.requestKitUpdate): check now and apply, whatever
 *  autoUpdate says. `at` is when, from the device key; each press is acted on once. */
function updateRequested(at) {
  if (!KIT_ON || stopping || !Number.isFinite(at) || at <= Math.abs(savedRequest) || at < unsavedRequest) return;
  unsavedRequest = at;
  try {
    writePrivateState(REQUEST_FILE, -at);
  } catch {
    requestSaveTimer ??= setTimeout(() => {
      requestSaveTimer = null;
      updateRequested(unsavedRequest);
    }, 1000);
    return log('could not save the Update press');
  }
  clearTimeout(requestSaveTimer);
  requestSaveTimer = null;
  unsavedRequest = 0;
  savedRequest = -at;
  retries = 0;
  void checkKit('Update pressed in KRNL OS', 'pressed');
}

function acknowledgeRequest(at) {
  if (!(at > 0) || savedRequest !== -at || unsavedRequest > at) return;
  clearTimeout(acknowledgementTimer);
  try {
    writePrivateState(REQUEST_FILE, at);
    savedRequest = at;
  } catch {
    log('could not acknowledge the Update press');
    acknowledgementTimer = setTimeout(() => acknowledgeRequest(at), 1000).unref();
  }
}

/** An older kit put its tools into this person's Claude Code and Codex as `atlas`; they are `krnl-os`
 *  now. Each time the installed kit starts, move its own old entry over, and nothing else: another
 *  program's `atlas`, or an entry with settings of its own, is left alone (atlas-mcp-register.mjs). It
 *  does nothing when there is nothing to move, and a CLI that is missing or misbehaving never stops the runner. */
async function migrateMcp() {
  try {
    const { register } = await import('./atlas-mcp-register.mjs');
    for (const r of await register({ mode: 'migrate' })) for (const line of r.lines) (r.skipped ? log : say)(line);
  } catch (e) {
    log(`could not check the KRNL OS tools in Claude Code and Codex: ${e.message}`);
  }
}

function scheduleKitChecks() {
  if (!kit) return say('kit updates are off: atlas-kit.mjs is missing; run update.sh once to get it');
  if (!KIT_ON) return say(`kit updates are off: running from ${kit.KIT_DIR}, not ~/.atlas`);
  const scheduled = () => void checkKit('scheduled check', 'scheduled');
  setTimeout(() => {
    scheduled();
    setInterval(scheduled, KIT_EVERY_MS);
  }, 30_000 + Math.random() * 60_000);
}

async function loop() {
  let backoff = 0;
  let wake = null;
  let waiting = false; // a run came in while a cycle was at work, which may have asked too early to see it
  let link = null;
  const firstCycle = cycle();
  recoverPendingLaunches();
  replaySavedReports();
  if (!ONCE) {
    setInterval(recoverPendingLaunches, IDLE_POLL_MS).unref();
    setInterval(replaySavedReports, IDLE_POLL_MS).unref();
  }
  for (let first = true;; first = false) {
    if (stopping) return;
    try {
      await (first ? firstCycle : cycle());
      backoff = 0;
    } catch (e) {
      if (e.status === 401) {
        say('the key was rejected. Make a new one in Settings → Agents');
        return shutdown('Key rejected', 1);
      }
      backoff = Math.min(backoff ? backoff * 2 : 5000, 60_000);
      say(`hub unreachable (${e.message}); retrying in ${backoff / 1000}s`);
    }
    if (ONCE) {
      await Promise.all([recovering, replayingReports]);
      launchEntries?.closeSync();
      reportEntries?.closeSync();
      while (starting.size || active.size || reporting) await new Promise((r) => setTimeout(r, 500));
      return;
    }
    // After the first successful cycle (which makes sure this device's agent exists), go live.
    if (!link && !backoff) {
      link = (await live(cfg, say)) || false;
      if (link) {
        link.watch(
          'agentLive:runnerWatch',
          { token: cfg.key, agent: SPEAKER, device: cfg.device, agents: Object.keys(MINE) },
          (r) => {
            const now = Date.now();
            const cancelled = cancelRuns(r.cancelled);
            const fresh = r.queued.filter((q) => q.expiresAt > now && !active.has(q.id) && !starting.has(q.id));
            if (fresh.length) named = fresh.filter((q) => q.direct).map((q) => q.id);
            if (cancelled || fresh.length) {
              if (wake) wake();
              else waiting = true;
            }
            updateRequested(r.update);
          },
          (e) => say(`live connection: ${e.message}`),
        );
        say('live: waiting for runs over a subscription (no polling)');
      }
    }
    if (waiting && !backoff) {
      waiting = false;
      continue;
    }
    const wait = backoff || (link ? HEARTBEAT_MS : (active.size || starting.size) ? POLL_MS : IDLE_POLL_MS);
    await new Promise((r) => {
      const t = setTimeout(r, wait);
      wake = () => {
        clearTimeout(t);
        r();
      };
    });
    wake = null;
  }
}

async function shutdown(signal, exit = 0) {
  if (stopping) return;
  stopping = true;
  say(`${signal}: stopping ${active.size} run(s)`);
  for (const e of active.values()) terminate(e, 'stopped');
  const deadline = Date.now() + 2 * KILL_GRACE_MS + 5000;
  while ((starting.size || active.size || reporting) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 200));
  process.exit(exit);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

if (CHECK) {
  const missing = Object.entries(cfg.agents).filter(([, cmd]) => !resolveCommand(cmd[0]));
  for (const [n, cmd] of missing) console.log(`✗ ${full(n)}: ${cmd[0]} is not on PATH`);
  for (const [n] of Object.entries(cfg.agents).filter(([n]) => !missing.some(([m]) => m === n))) {
    const preset = cfg.presets[n];
    if (preset) console.log(`${probe(preset).ready ? '✓' : '!'} ${full(n)}: ${probe(preset).note}`);
  }
  try {
    await api('checkin', { doing: 'runner check' });
    console.log(`✓ connected to ${cfg.url}`);
    console.log(`✓ offering: ${Object.keys(MINE).join(', ')}`);
  } catch (e) {
    console.log(`✗ ${e.message}`);
    process.exit(1);
  }
  process.exit(missing.length ? 1 : 0);
}

// Started by a runner that just updated itself on Windows (restartOnNewCode): let it exit first.
const replaces = Number(process.env.ATLAS_RUNNER_REPLACES);
delete process.env.ATLAS_RUNNER_REPLACES;
for (let i = 0; replaces && i < 120; i++) {
  try {
    process.kill(replaces, 0);
  } catch {
    break;
  }
  await new Promise((r) => setTimeout(r, 500));
}

say(`offering ${Object.keys(MINE).join(', ')} from ${cfg.device}${KIT ? ` (kit ${KIT})` : ''}`);
if (!Object.keys(projectDirs()).length) {
  say(`no projects folder: every run works in an empty folder of its own. To let edit runs work on your projects, run: node ${JSON.stringify(path.join(path.dirname(fileURLToPath(import.meta.url)), 'atlas-runner.mjs'))} --projects <folder>`);
}
sweepScratch();
if (!ONCE) setInterval(sweepScratch, 3_600_000).unref();
if (!ONCE) scheduleKitChecks();
if (KIT_ON) setTimeout(() => void migrateMcp(), 5_000).unref();
if (KIT_ON && savedRequest < 0) void checkKit('resuming Update pressed in KRNL OS', 'pressed');
await loop();

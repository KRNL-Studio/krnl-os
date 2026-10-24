#!/usr/bin/env node
/*
 * atlas-mcp-register: put the KRNL OS tools into this person's own Claude Code and Codex.
 * Node 18+, no dependencies. It never runs a shell: every command is execFile with an argument array.
 *
 * The device's MCP server (atlas-mcp.mjs) is registered in each CLI as `krnl-os`. Before KRNL OS had
 * its name it was registered as `atlas`. That old entry is replaced, but only when it is ours: a
 * user-scope stdio server that runs node on this kit's atlas-mcp.mjs, with no other arguments, no
 * environment, and not switched off. Anything else called `atlas` or `krnl-os` belongs to someone
 * else, or was set up by hand, and is left exactly as it is. The old entry goes only once `krnl-os`
 * is confirmed to run this kit.
 *
 *   node atlas-mcp-register.mjs           connect: add krnl-os where it is missing, then drop our old atlas
 *   node atlas-mcp-register.mjs migrate   only move an existing atlas entry over (the runner does this
 *                                         each time it starts, so an updated device needs no one to set it up again)
 *
 * A CLI that is not installed is skipped. Nothing here makes the script or the runner that calls it fail.
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SERVER = 'krnl-os';
/** What the server was called before the rename. Only our own entry under this name is ever removed. */
export const LEGACY_SERVER = 'atlas';
export const CLIS = [
  { name: 'claude', label: 'Claude Code' },
  { name: 'codex', label: 'Codex' },
];

const KIT_DIR = path.dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';

// ------------------------------------------------------------ reading an entry

/**
 * What `claude mcp get`, `codex mcp get` or `codex mcp get --json` says about one server, or null when
 * it is not something this can read. `args` is the argument list when the output has one (JSON) and
 * `argText` the printed line when it does not. `env` is whether it has an environment of its own.
 */
export function describe(output) {
  const text = String(output).trim();
  if (text.startsWith('{')) {
    try {
      const j = JSON.parse(text);
      const t = j.transport ?? {};
      return {
        scope: null,
        type: t.type ?? null,
        command: typeof t.command === 'string' ? t.command : null,
        args: Array.isArray(t.args) ? t.args.map(String) : null,
        argText: null,
        env: !!(t.env && Object.keys(t.env).length) || !!t.env_vars?.length,
        disabled: j.enabled === false,
      };
    } catch {
      return null;
    }
  }
  // "Key: value" lines. Claude lists an environment's variables, indented, under its heading.
  const fields = {};
  let heading = null;
  for (const line of text.split(/\r?\n/)) {
    const field = /^\s*([A-Za-z][A-Za-z _]*?):\s*(.*)$/.exec(line);
    if (heading && /^\s{3,}\S/.test(line)) {
      fields[heading].push(line.trim());
      continue;
    }
    heading = null;
    if (!field) continue;
    const key = field[1].toLowerCase();
    if (key === 'environment' && !field[2]) fields[(heading = key)] = [];
    else if (!(key in fields)) fields[key] = field[2].trim();
  }
  if (typeof fields.command !== 'string') return null;
  const dash = (v) => (v === undefined || v === '-' ? '' : v);
  return {
    scope: fields.scope ?? null,
    type: (fields.type ?? fields.transport ?? '').toLowerCase() || null,
    command: fields.command,
    args: null,
    argText: dash(fields.args),
    env: Array.isArray(fields.environment) ? fields.environment.length > 0 : dash(fields.env) !== '',
    disabled: fields.enabled === 'false',
  };
}

const sameFile = (a, b) => {
  const norm = (p) => (WIN ? path.resolve(p).toLowerCase() : path.resolve(p));
  if (norm(a) === norm(b)) return true;
  try {
    return norm(fs.realpathSync(a)) === norm(fs.realpathSync(b));
  } catch {
    return false;
  }
};

/**
 * Is this entry the one the KRNL OS kit makes? 'ours' runs node on this kit's atlas-mcp.mjs, in the
 * user's own config, and nothing else about it was changed. 'customised' runs our kit too but has
 * settings of its own (an environment, or switched off), which replacing it would lose. Anything
 * else, including an entry that could not be read as one of these, is 'foreign'.
 */
export function classify(entry, mcpPath) {
  if (!entry) return 'foreign';
  const runsNode =
    typeof entry.command === 'string' && /^node(\.exe)?$/i.test(path.basename(entry.command.replace(/\\/g, '/')));
  const onKit = entry.args
    ? entry.args.length === 1 && sameFile(entry.args[0], mcpPath)
    : !!entry.argText && sameFile(entry.argText, mcpPath);
  const userScope = entry.scope === null || /^user/i.test(entry.scope);
  if (!(runsNode && onKit && userScope && (entry.type === null || entry.type === 'stdio'))) return 'foreign';
  return entry.env || entry.disabled ? 'customised' : 'ours';
}

// ------------------------------------------------------------ deciding

/**
 * What to do for one CLI, from the state of its `atlas` and `krnl-os` entries
 * ('absent', 'ours', 'customised', 'foreign' or 'unreadable'). `add` says to register krnl-os;
 * `remove` says to take out the old atlas entry, which the caller does only once krnl-os is
 * confirmed to run this kit. In 'migrate' mode nothing happens unless our own old entry is there.
 */
export function decide(mode, atlas, krnl) {
  const oldIsOurs = atlas === 'ours';
  if (mode === 'migrate' && !oldIsOurs) return { add: false, remove: false };
  const add = krnl === 'absent';
  const krnlRunsKit = krnl === 'ours' || krnl === 'customised';
  return { add, remove: oldIsOurs && (add || krnlRunsKit) };
}

// ------------------------------------------------------------ finding and running the CLIs

const PATHEXT = (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
const SHIM = /\.(cmd|bat)$/i;
const isFile = (p) => {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
};

/**
 * Where a CLI is, as `{ file, pre }` for execFile, or null. On Windows an npm .cmd shim needs a shell,
 * which this never uses, so a shim that just runs a JS file with node is run through node directly (as
 * the runner does), and any other shim counts as not found.
 */
export function findCli(name, env = process.env) {
  for (const dir of String(env.PATH || env.Path || '')
    .split(path.delimiter)
    .filter(Boolean)) {
    const names = WIN
      ? PATHEXT.slice()
          .sort((a, b) => Number(SHIM.test(a)) - Number(SHIM.test(b)))
          .map((ext) => name + ext)
      : [name];
    for (const file of names.map((n) => path.join(dir, n)).filter(isFile)) {
      if (!SHIM.test(file)) return { file, pre: [] };
      const script = /"%~?dp0%\\?([^"%]+?\.[cm]?js)"/i.exec(fs.readFileSync(file, 'utf8'))?.[1];
      const entry = script && path.join(path.dirname(file), script);
      if (entry && isFile(entry)) return { file: process.execPath, pre: [entry] };
    }
  }
  return null;
}

/** Run a program with an argument array and no shell. Never rejects: `code` is the exit code, or 1. */
export function execute(file, args) {
  return new Promise((resolve) => {
    const child = execFile(
      file,
      args,
      { timeout: 30_000, maxBuffer: 1 << 20, windowsHide: true, encoding: 'utf8' },
      (error, stdout, stderr) =>
        resolve({
          code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
          stdout: stdout ?? '',
          stderr: stderr ?? '',
        }),
    );
    child.stdin?.end();
  });
}

// ------------------------------------------------------------ doing it

/**
 * Bring each installed CLI's registration up to date (see the top of this file for the two modes).
 * `find(name)` says where a CLI is, and `run(cli, args)` runs it; both are injectable for tests.
 * Returns, per CLI, `{ cli, atlas, krnl, commands, lines, skipped }`: the states it found, the commands it
 * ran, what to tell the person, and whether the CLI was missing.
 */
export async function register({
  dir = KIT_DIR,
  mode = 'setup',
  find = findCli,
  run,
  node = WIN ? process.execPath : 'node',
} = {}) {
  const mcpPath = path.join(dir, 'atlas-mcp.mjs');
  const results = [];
  for (const { name, label } of CLIS) {
    const result = { cli: name, atlas: null, krnl: null, commands: [], lines: [], skipped: false };
    results.push(result);
    const where = find(name);
    if (!where) {
      result.skipped = true;
      result.lines.push(`${label} is not installed, or not on PATH; skipped`);
      continue;
    }
    const exec = (args) => {
      result.commands.push([name, ...args]);
      return run ? run(name, args) : execute(where.file, [...where.pre, ...args]);
    };
    const read = async (server) => {
      let r = await exec(['mcp', 'get', server, ...(name === 'codex' ? ['--json'] : [])]);
      // A Codex from before `--json` prints the same fields as text.
      if (r.code !== 0 && name === 'codex' && /unexpected argument|unknown option/i.test(r.stderr))
        r = await exec(['mcp', 'get', server]);
      if (r.code !== 0) return /no mcp server named/i.test(r.stdout + r.stderr) ? 'absent' : 'unreadable';
      const entry = describe(r.stdout);
      return entry ? classify(entry, mcpPath) : 'unreadable';
    };
    const scope = name === 'claude' ? ['--scope', 'user'] : [];
    const left = (what, why) => result.lines.push(`${label}: ${what} ${why}; left as it is`);

    result.atlas = await read(LEGACY_SERVER);
    // In migrate mode with no old entry of ours there is nothing to learn about krnl-os either.
    result.krnl = mode === 'migrate' && result.atlas !== 'ours' ? null : await read(SERVER);
    const { add, remove } = decide(mode, result.atlas, result.krnl);

    if (result.krnl === null) {
      if (result.atlas === 'customised') left(`the "${LEGACY_SERVER}" entry`, 'has settings of its own');
      else if (result.atlas === 'unreadable') left(`the "${LEGACY_SERVER}" entry`, 'could not be read');
      continue;
    }

    let krnl = result.krnl;
    if (add) {
      const added = await exec(['mcp', 'add', ...scope, SERVER, '--', node, mcpPath]);
      krnl = added.code === 0 ? await read(SERVER) : 'failed';
      if (krnl === 'ours') result.lines.push(`✓ KRNL OS tools added to ${label}`);
      else
        result.lines.push(
          `${label}: could not add "${SERVER}" (${(added.stderr || added.stdout).trim().split('\n')[0] || `exit ${added.code}`})`,
        );
      result.krnl = krnl === 'ours' ? 'added' : krnl;
    } else if (krnl === 'ours') result.lines.push(`✓ KRNL OS tools already in ${label}`);
    else if (krnl === 'customised') left(`"${SERVER}"`, 'has settings of its own');
    else if (krnl === 'foreign') left(`"${SERVER}"`, "is another program's server");
    else left(`"${SERVER}"`, 'could not be read');

    if (remove && (krnl === 'ours' || krnl === 'customised')) {
      const removed = await exec(['mcp', 'remove', ...scope, LEGACY_SERVER]);
      result.atlas = removed.code === 0 ? 'removed' : 'failed';
      result.lines.push(
        removed.code === 0
          ? `✓ ${label} now has the tools as "${SERVER}", not "${LEGACY_SERVER}"`
          : `${label}: could not remove the old "${LEGACY_SERVER}" entry (exit ${removed.code})`,
      );
    } else if (result.atlas === 'ours')
      result.lines.push(
        `${label}: kept the old "${LEGACY_SERVER}" entry, because "${SERVER}" is not confirmed to run this kit`,
      );
    else if (result.atlas === 'foreign') left(`the "${LEGACY_SERVER}" entry`, "is another program's server");
    else if (result.atlas === 'customised') left(`the "${LEGACY_SERVER}" entry`, 'has settings of its own');
    else if (result.atlas === 'unreadable') left(`the "${LEGACY_SERVER}" entry`, 'could not be read');
  }
  return results;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  try {
    for (const r of await register({ mode: process.argv[2] === 'migrate' ? 'migrate' : 'setup' }))
      for (const line of r.lines) console.log(line);
  } catch (e) {
    console.log(`! could not set up the KRNL OS tools in Claude Code and Codex (${e.message})`);
  }
}

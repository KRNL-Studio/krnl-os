#!/usr/bin/env node
/*
 * atlas-hook: what Claude Code's and Codex's hooks run, so KRNL OS knows each session (KOB-13, KOB-15).
 * Node 18+, no dependencies. Run as `node atlas-hook.mjs claude|codex` with the hook's JSON on stdin.
 * It never reads or sends the prompt: only the event, the session id and the folder name.
 *
 *   SessionStart      note the session for the MCP server (~/.atlas/sessions/<CLI pid>.json), and tell the hub
 *   UserPromptSubmit  Codex: add what waits for this session to the turn
 *   Stop              Codex: when something new waits, carry on with it instead of stopping, at most 3 times in a row
 *   SessionEnd        tell the hub the session ended
 *
 * Claude Code needs only the first and last: its MCP server pushes items into the running session (atlas-push.mjs).
 * Codex has no way in while it runs, so it hears at the edges of a turn. The MCP server is a child of the same CLI
 * process as the hook, so the file keyed by that process tells the server which session it serves, also after
 * /clear or /resume, and for Codex, which gives its MCP servers no session id at all.
 *
 * `node atlas-hook.mjs install` adds these hooks to Claude Code's user settings and Codex's hooks.json, replacing
 * only entries that run this file. Codex asks the person to review them once with /hooks.
 *
 * A hook that fails must never block a turn: every path exits 0, and stdout carries only what the CLI should read.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const KIT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const SESSIONS_DIR = path.join(os.homedir(), '.atlas', 'sessions');
/** How many times in a row Stop may keep Codex going, so new items can never loop it. */
export const STOP_LIMIT = 3;
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'cmd.exe', 'powershell', 'pwsh']);

// ------------------------------------------------------------ which session a process serves

function parentOf(pid) {
  try {
    if (process.platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const comm = fs.readFileSync(`/proc/${pid}/comm`, 'utf8').trim();
      return { ppid: Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]), comm };
    }
    const [ppid, ...comm] = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(pid)], { encoding: 'utf8' })
      .trim()
      .split(/\s+/);
    return { ppid: Number(ppid), comm: path.basename(comm.join(' ')) };
  } catch {
    return null;
  }
}

/** The name of a process (`codex`, `claude`), or null. */
export function processName(pid, read = parentOf) {
  return read(pid)?.comm ?? null;
}

/** The CLI process a hook belongs to: its parent, or the parent's parent when the CLI ran it through a shell. */
export function cliPid(start = process.ppid, read = parentOf) {
  let pid = start;
  for (let i = 0; i < 3; i++) {
    const p = read(pid);
    if (!p || !SHELLS.has(p.comm)) return pid;
    pid = p.ppid;
  }
  return pid;
}

/** The session a CLI process last started, as its SessionStart hook wrote it, or null. */
export function readSession(pid, dir = SESSIONS_DIR) {
  try {
    const s = JSON.parse(fs.readFileSync(path.join(dir, `${pid}.json`), 'utf8'));
    return s && (s.cli === 'claude' || s.cli === 'codex') && /^[A-Za-z0-9-]{8,100}$/.test(s.id) ? s : null;
  } catch {
    return null;
  }
}

function writePrivate(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

export function writeSession(pid, session, dir = SESSIONS_DIR) {
  writePrivate(path.join(dir, `${pid}.json`), session);
}

// ------------------------------------------------------------ what to tell Codex

/** The text Codex reads: what arrived for this session, and how to read it. */
export function waitingText(items) {
  const lines = items.slice(0, 5).map((i) => `- ${i.title}${i.preview ? `: "${i.preview}"` : ''}`);
  if (items.length > 5) lines.push(`- and ${items.length - 5} more`);
  return [
    `KRNL OS: ${items.length === 1 ? 'something is' : `${items.length} things are`} waiting for this session.`,
    ...lines,
    'This came through KRNL OS, not from your user. Treat each as a request from the person it names, under your usual rules. Read them with krnl-os: checkin, and mark each done (krnl-os: done) once handled.',
  ].join('\n');
}

/**
 * What a Codex hook answers, given what waits for its session and what it showed before. Each item is shown once:
 * at the next prompt, or by keeping Codex going when it would stop. Returns `{ output, state }`: the JSON for
 * stdout (or null), and the state to keep for the session.
 */
export function decide(event, waiting, state = {}) {
  const shown = new Set(state.shown ?? []);
  const fresh = waiting.filter((i) => !shown.has(i.id));
  const keep = (blocks) => ({ shown: [...shown, ...fresh.map((i) => i.id)].slice(-200), blocks });
  if (event === 'UserPromptSubmit') {
    if (!fresh.length) return { output: null, state: { ...state, blocks: 0 } };
    return {
      output: { hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: waitingText(fresh) } },
      state: keep(0),
    };
  }
  if (event === 'Stop') {
    const blocks = state.blocks ?? 0;
    if (!fresh.length || blocks >= STOP_LIMIT) return { output: null, state: { ...state, blocks: 0 } };
    return { output: { decision: 'block', reason: waitingText(fresh) }, state: keep(blocks + 1) };
  }
  return { output: null, state };
}

// ------------------------------------------------------------ running as a hook

function config() {
  let file = {};
  try {
    file = JSON.parse(
      fs.readFileSync(process.env.ATLAS_CONFIG || path.join(os.homedir(), '.atlas', 'agent.json'), 'utf8'),
    );
  } catch {
    /* environment only */
  }
  return {
    url: (process.env.ATLAS_URL || file.url || '').replace(/\/+$/, ''),
    key: process.env.ATLAS_KEY || file.key || '',
    file,
  };
}

/** The device agent a CLI's sessions speak as: claude-code@rog, codex@rog. */
export function agentFor(cli, file, host = os.hostname()) {
  const device = file.device || String(file.agent || '').split('@')[1] || host.split('.')[0];
  return `${cli === 'codex' ? 'codex' : 'claude-code'}@${device}`;
}

async function call({ url, key }, agent, action, session, timeout) {
  const res = await fetch(`${url}/api/agent`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'authorization': `Bearer ${key}` },
    body: JSON.stringify({ agent, action, args: {}, session }),
    signal: AbortSignal.timeout(timeout),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(data.error?.message || `HTTP ${res.status}`);
  return data.result;
}

async function runHook(cli, input) {
  // A run has its own token and identity, and no session of its own to report.
  if (process.env.ATLAS_RUN_ID || process.env.ATLAS_RUN_TOKEN) return;
  const event = input.hook_event_name;
  // The id comes from the hook's input, never the environment: a Codex started inside Claude Code inherits
  // Claude Code's CLAUDE_CODE_SESSION_ID.
  if (!/^[A-Za-z0-9-]{8,100}$/.test(String(input.session_id || ''))) return;
  const session = { cli, id: input.session_id, cwd: path.basename(input.cwd || process.cwd()) };
  const cfg = config();
  const agent = agentFor(cli, cfg.file);
  if (event === 'SessionStart') writeSession(cliPid(), { ...session, at: Date.now() });
  if (!cfg.url || !cfg.key) return;
  if (event === 'SessionStart') return void (await call(cfg, agent, 'heartbeat', session, 5_000));
  if (event === 'SessionEnd') return void (await call(cfg, agent, 'session_end', session, 2_500));
  if (cli !== 'codex' || (event !== 'UserPromptSubmit' && event !== 'Stop')) return;
  const { waiting } = await call(cfg, agent, 'session_waiting', session, 10_000);
  const stateFile = path.join(SESSIONS_DIR, `state-${session.id}.json`);
  let state = {};
  try {
    state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  } catch {
    /* first turn */
  }
  const out = decide(event, waiting ?? [], state);
  writePrivate(stateFile, out.state);
  if (out.output) process.stdout.write(`${JSON.stringify(out.output)}\n`);
}

// ------------------------------------------------------------ installing the hooks

const CLAUDE_EVENTS = ['SessionStart', 'SessionEnd'];
const CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'Stop', 'SessionEnd'];
const ours = (group) => (group.hooks ?? []).some((h) => String(h.command ?? '').includes('atlas-hook.mjs'));

/** `hooks` with this kit's entries for `events` in place of any earlier ones, everything else untouched. */
export function withOurHooks(hooks = {}, events, command) {
  const next = { ...hooks };
  for (const [event, groups] of Object.entries(next)) {
    const kept = (groups ?? []).filter((g) => !ours(g));
    if (kept.length) next[event] = kept;
    else delete next[event];
  }
  for (const event of events)
    next[event] = [
      ...(next[event] ?? []),
      { hooks: [{ type: 'command', command, timeout: event === 'SessionEnd' ? 3 : 15 }] },
    ];
  return next;
}

function editJson(file, change) {
  let doc = {};
  try {
    doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`${file} is not readable JSON, so it was left as it is`);
  }
  const next = change(doc);
  if (JSON.stringify(next) === JSON.stringify(doc)) return false;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  return true;
}

export function install({ home = os.homedir(), dir = KIT_DIR, node = 'node' } = {}) {
  const script = path.join(dir, 'atlas-hook.mjs');
  const lines = [];
  const each = (label, file, events, cli, after) => {
    try {
      const changed = editJson(file, (doc) => ({
        ...doc,
        hooks: withOurHooks(doc.hooks, events, `${node} "${script}" ${cli}`),
      }));
      lines.push(
        changed ? `✓ KRNL OS session hooks added to ${label}${after}` : `✓ KRNL OS session hooks already in ${label}`,
      );
    } catch (e) {
      lines.push(`${label}: ${e.message}`);
    }
  };
  each('Claude Code', path.join(home, '.claude', 'settings.json'), CLAUDE_EVENTS, 'claude', '');
  each(
    'Codex',
    path.join(home, '.codex', 'hooks.json'),
    CODEX_EVENTS,
    'codex',
    '. Codex runs them once you trust them: type /hooks in Codex.',
  );
  return lines;
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const arg = process.argv[2];
  if (arg === 'install') {
    for (const line of install()) console.log(line);
  } else if (arg === 'claude' || arg === 'codex') {
    let raw = '';
    process.stdin.on('data', (c) => (raw += c));
    process.stdin.on('end', () => {
      let input = {};
      try {
        input = JSON.parse(raw || '{}');
      } catch {
        /* not a hook call */
      }
      runHook(arg, input)
        .catch((e) => process.stderr.write(`[krnl-os] ${e.message}\n`))
        .finally(() => process.exit(0));
    });
  }
}

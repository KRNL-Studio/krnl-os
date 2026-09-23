#!/usr/bin/env node
/* Atlas MCP server.
 *
 * Model-agnostic by construction: MCP over stdio is an open protocol, this speaks
 * plain newline-delimited JSON-RPC 2.0, and it has zero dependencies. Any MCP
 * client can drive it — Claude Code, Codex, Cursor, Zed, or something you write.
 *
 * It talks to the library on disk rather than to the running app, because files
 * are the truth (SPEC §13). Writes append to history.jsonl; the app is watching
 * that file and picks them up live, and if the app is closed it replays them on
 * next open. Either way nothing is lost and nothing has to be running.
 *
 * It never computes geometry. Cards are submitted without coordinates and the app
 * places them, because only the browser can measure text. A second layout
 * estimator living out here is precisely what broke the previous version.
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID, createHash } from 'node:crypto';
import { spawn } from 'node:child_process';

const LIB = process.env.ATLAS_LIBRARY || path.join(os.homedir(), 'Atlas');
const EXT = 'atlas';
const NOTE_EXT = 'note';

/* work-core.js is the app's reducer and the only thing that turns log events
 * into state. It is a classic script imported for its side effect — it sets
 * globalThis.WorkCore — so the server and the app cannot drift apart. It sits
 * beside this file once installed, and in ../web/ in the source tree. */
try { await import('./work-core.js'); } catch { await import('../web/work-core.js'); }
const W = globalThis.WorkCore;
if (!W) throw new Error('work-core.js did not define WorkCore');

// ---------------------------------------------------------------- library

/* Boards and notes are files, so they only exist where the library does. On a
 * Linux box whose agents drive the shared workspace there is no ~/Atlas, and
 * quietly creating an empty one there makes a second, lonely library rather
 * than a useful default — so say so instead, unless ATLAS_LIBRARY asked for
 * one here deliberately. */
const libHere = () => fs.existsSync(LIB);

function ensure() {
  if (!libHere()) {
    if (!process.env.ATLAS_LIBRARY) {
      throw new Error(
        `There is no Atlas library on this machine (looked in ${LIB}). Boards and notes are files in Rohit's ` +
        `library, so they only work on a machine that has it. Projects, tasks and messages work anywhere. ` +
        `Set ATLAS_LIBRARY to start a library here.`);
    }
    fs.mkdirSync(LIB, { recursive: true });
  }
  return LIB;
}

/** Package directories of one kind. Dot directories and the insides of a
 *  package are never descended into: a board or note is a leaf. */
function walk(dir, ext, out = []) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (name.startsWith('.')) continue;
    const p = path.join(dir, name);
    try { if (!fs.statSync(p).isDirectory()) continue; } catch { continue; }
    if (name.endsWith('.' + EXT) || name.endsWith('.' + NOTE_EXT)) {
      if (name.endsWith('.' + ext)) out.push(p);
      continue;
    }
    walk(p, ext, out);
  }
  return out;
}

function listBoards() {
  ensure();
  return walk(LIB, EXT).map(p => {
    const file = path.join(p, 'board.json');
    let board = {};
    try { board = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    return {
      name: path.basename(p, '.' + EXT),
      folder: path.relative(LIB, path.dirname(p)) || '.',
      path: p,
      id: board.id || '',
      cards: (board.cards || []).length,
      modified: fs.existsSync(file) ? fs.statSync(file).mtime.toISOString() : null,
    };
  }).sort((a, b) => (a.modified < b.modified ? 1 : -1));
}

function resolveBoard(nameOrPath) {
  const all = listBoards();
  if (!nameOrPath) {
    if (!all.length) throw new Error('There are no boards yet. Create one with atlas_create_board.');
    return all[0].path;
  }
  if (nameOrPath.endsWith('.' + EXT) && fs.existsSync(nameOrPath)) return nameOrPath;
  const hit = all.find(b => b.name.toLowerCase() === String(nameOrPath).toLowerCase())
           || all.find(b => b.id === nameOrPath);
  if (!hit) throw new Error(`No board named "${nameOrPath}". Use atlas_list_boards to see what exists.`);
  return hit.path;
}

const readBoard = dir => JSON.parse(fs.readFileSync(path.join(dir, 'board.json'), 'utf8'));
const writeBoard = (dir, b) => fs.writeFileSync(path.join(dir, 'board.json'), JSON.stringify(b, null, 2));

/* Put a picture into a board and return the name an image component refers to.
 *
 * Without this an agent could add an image component but never fill it: the only
 * writer was the app's own file picker, so a board built entirely by an agent
 * could not contain a single picture. Same convention as the app uses, content
 * hash for the name, so writing the same file twice costs nothing and never
 * makes a second copy. */
function addMedia(dir, { file, data, ext }) {
  const buf = file ? fs.readFileSync(file) : Buffer.from(data, 'base64');
  const e = (ext || (file ? path.extname(file).slice(1) : 'png') || 'png').toLowerCase();
  const digest = createHash('sha256').update(buf).digest('hex');
  const name = `${digest}.${e}`;
  const mediaDir = path.join(dir, 'media');
  fs.mkdirSync(mediaDir, { recursive: true });
  const dest = path.join(mediaDir, name);
  if (!fs.existsSync(dest)) fs.writeFileSync(dest, buf);
  return { name, bytes: buf.length };
}

/** Swap every `file` an image component carried for a stored media name. */
function ingestMedia(dir, cards) {
  let n = 0;
  const walk = list => {
    for (const k of list || []) {
      if (k._file) {
        try { k.media = addMedia(dir, { file: k._file }).name; n++; }
        catch (e) { throw new Error(`could not read image ${k._file}: ${e.message}`); }
        delete k._file;
      }
      if (k.children) walk(k.children);
    }
  };
  for (const c of cards) { walk(c.components); (c.children || []).forEach(ch => walk(ch.components)); }
  return n;
}

function readHistory(dir) {
  const f = path.join(dir, 'history.jsonl');
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).flatMap(l => {
    try { return [JSON.parse(l)]; } catch { return []; }
  });
}

function appendHistory(dir, entries) {
  const f = path.join(dir, 'history.jsonl');
  fs.appendFileSync(f, entries.map(e => JSON.stringify(e)).join('\n') + '\n');
}

const uid = p => p + randomUUID().replace(/-/g, '').slice(0, 10);

// ---------------------------------------------------------------- model helpers

/**
 * Components carry no typography unless the caller deliberately overrides it.
 * Font, size, weight and tone resolve through the board's theme by role, so a
 * board stays coherent and "headings are handwritten" is one decision rather
 * than a property repeated on every card.
 */
function makeComponent(spec) {
  const kind = spec.kind || 'text';
  const base = { id: uid('k'), kind };
  for (const prop of ['size', 'weight', 'tone', 'family', 'align']) {
    if (spec[prop] !== undefined) base[prop] = spec[prop];
  }
  if (spec.reveal !== undefined) base.reveal = spec.reveal;

  if (kind === 'bullets') base.items = spec.items || [];
  else if (kind === 'checklist') {
    base.items = spec.items || [];
    // Always the same length as items, so nothing downstream has to wonder.
    base.done = base.items.map((_, i) => !!(spec.done || [])[i]);
  }
  else if (kind === 'image') {
    base.media = spec.media || null;
    // A path is carried through and swapped for a stored name once the board
    // directory is known. Without it, building a board with pictures took three
    // round trips — make the board, add the media, then edit the cards — because
    // the media has nowhere to live until the board exists.
    if (spec.file) base._file = spec.file;
  }
  else if (kind === 'link') { base.title = spec.title || spec.text || 'Link'; base.host = spec.host || ''; }
  else if (kind === 'accordion') { base.text = spec.text || ''; base.body = spec.body || ''; base.open = false; }
  else if (kind === 'toggle') {
    base.text = spec.text || 'Toggle';
    base.open = spec.open !== false;
    base.children = (spec.children || []).map(makeComponent);
  }
  else if (kind !== 'divider') base.text = spec.text || '';
  return base;
}

/** Cards carry no x/y. The app assigns geometry, because only it can measure. */
function makeCard(spec) {
  const components = spec.components?.length
    ? spec.components.map(makeComponent)
    : [makeComponent({ kind: spec.kind || 'text', text: spec.text || '' })];
  return {
    id: uid('c'),
    x: null, y: null,
    width: { mode: 'fixed', value: spec.width || 380 },
    height: { mode: 'hug' },
    chrome: {
      background: spec.background !== false,
      border: spec.border !== false,
      fill: spec.fill || 'white',
    },
    components,
    children: [],
  };
}

function emptyBoard(name) {
  return { id: uid('b'), name, theme: 'paper', links: [], arrows: [], cards: [] };
}

/** Apply an op to a plain board object. Mirrors the app's applier exactly. */
function applyOp(board, op) {
  const find = id => board.cards.find(c => c.id === id);
  switch (op.type) {
    case 'createCard': board.cards.push(op.card); return { type: 'deleteCard', cardId: op.card.id };
    case 'deleteCard': {
      const i = board.cards.findIndex(c => c.id === op.cardId);
      if (i < 0) return { type: 'noop' };
      const [gone] = board.cards.splice(i, 1);
      const orphaned = (board.arrows || []).filter(a => a.from.cardId === op.cardId || a.to.cardId === op.cardId);
      board.arrows = (board.arrows || []).filter(a => !orphaned.includes(a));
      return { type: 'createCard', card: gone, arrows: orphaned };
    }
    case 'createArrow': (board.arrows ||= []).push(op.arrow); return { type: 'deleteArrow', arrowId: op.arrow.id };
    case 'deleteArrow': {
      const i = (board.arrows || []).findIndex(a => a.id === op.arrowId);
      if (i < 0) return { type: 'noop' };
      const [gone] = board.arrows.splice(i, 1);
      return { type: 'createArrow', arrow: gone };
    }
    case 'addComponent': {
      const c = find(op.cardId); if (!c) return { type: 'noop' };
      c.components.splice(op.index ?? c.components.length, 0, op.component);
      return { type: 'removeComponent', cardId: op.cardId, cmpId: op.component.id };
    }
    case 'removeComponent': {
      const c = find(op.cardId); if (!c) return { type: 'noop' };
      const i = c.components.findIndex(k => k.id === op.cmpId);
      if (i < 0) return { type: 'noop' };
      const [gone] = c.components.splice(i, 1);
      return { type: 'addComponent', cardId: op.cardId, index: i, component: gone };
    }
    case 'patchComponent': {
      const c = find(op.cardId); if (!c) return { type: 'noop' };
      const k = c.components.find(x => x.id === op.cmpId); if (!k) return { type: 'noop' };
      const before = {};
      for (const key of Object.keys(op.patch)) before[key] = k[key];
      Object.assign(k, op.patch);
      return { type: 'patchComponent', cardId: op.cardId, cmpId: op.cmpId, patch: before };
    }
    case 'setChrome': {
      const c = find(op.cardId); if (!c) return { type: 'noop' };
      const before = { ...c.chrome };
      Object.assign(c.chrome, op.patch);
      return { type: 'setChrome', cardId: op.cardId, patch: before };
    }
    case 'moveCard': {
      const c = find(op.cardId); if (!c) return { type: 'noop' };
      const before = { x: c.x, y: c.y };
      c.x = op.x; c.y = op.y;
      return { type: 'moveCard', cardId: op.cardId, ...before };
    }
    case 'setBoard': {
      const before = {};
      for (const k of Object.keys(op.patch)) before[k] = board[k];
      Object.assign(board, op.patch);
      return { type: 'setBoard', patch: before };
    }
    case 'setTheme': {
      const before = board.theme; board.theme = op.theme;
      return { type: 'setTheme', theme: before };
    }
    default: return { type: 'noop' };
  }
}

function commit(dir, board, ops, label) {
  const entries = [];
  for (const op of ops) {
    const inv = applyOp(board, op);
    entries.push({ t: Date.now(), by: 'agent', label: label || op.type, op, inv });
  }
  writeBoard(dir, board);
  if (entries.length) appendHistory(dir, entries);
  return entries.length;
}

/**
 * Ask for this board specifically. `open -a Atlas` only brings the app forward; if
 * it is already running with another board open, nothing would happen.
 *
 * settings.lastBoard covers a cold start; pendingOpen is what a running app
 * watches for and switches to.
 */
function openInApp(dir) {
  try {
    const support = path.join(LIB, '.atlas');
    fs.mkdirSync(support, { recursive: true });
    const file = path.join(support, 'settings.json');
    let settings = {};
    try { settings = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {}
    settings.lastBoard = dir;
    fs.writeFileSync(file, JSON.stringify(settings));
    // A one-shot request the running app polls for. lastBoard alone only covers
    // a cold start; this is what makes an already-open app switch.
    fs.writeFileSync(path.join(support, 'open-request'), dir);
  } catch {}
  try { spawn('open', ['-a', 'Atlas'], { stdio: 'ignore', detached: true }).unref(); } catch {}
  return dir;
}

// ---------------------------------------------------------------- workspace

/* Projects, tasks, messages and agent check-ins are one append-only log,
 * replayed through WorkCore. It has two homes and the tools cannot tell them
 * apart: LIB/.workspace/log.jsonl on Rohit's own machine, and a shared log in
 * the cloud when this device is wired up to it (ATLAS_URL + ATLAS_KEY, in the
 * environment or in ~/.atlas-agent.json). Same events, same reducer, so an
 * agent on a Linux box and the app on the MacBook see one workspace.
 *
 * Nothing here ever rewrites the log. Everything appends. */

const WORK_DIR = path.join(LIB, '.workspace');
const LOG = path.join(WORK_DIR, 'log.jsonl');
const DAY = 86400000;

const CONFIG = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(os.homedir(), '.atlas-agent.json'), 'utf8')) || {}; }
  catch { return {}; }
})();
const URL_ = process.env.ATLAS_URL || CONFIG.url || '';
const KEY_ = process.env.ATLAS_KEY || CONFIG.key || '';
const REMOTE = !!(URL_ && KEY_);
const WHERE = REMOTE ? `shared workspace at ${URL_}` : LOG;

async function api(action, body) {
  let res;
  try {
    res = await fetch(URL_, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-atlas-owner': KEY_ },
      body: JSON.stringify(Object.assign({ action }, body)),
    });
  } catch (e) {
    throw new Error(`cannot reach the shared workspace at ${URL_} (${e.message}). It will accept the writes once it is back.`);
  }
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch {}
  if (!res.ok) {
    const why = res.status === 401 ? 'the workspace key was rejected — check ATLAS_KEY or ~/.atlas-agent.json' : (data && data.error) || text.slice(0, 200);
    throw new Error(`workspace ${action} failed (${res.status}): ${why}`);
  }
  return data || {};
}

/* Pulled events are kept for the life of the process and topped up by delta, so
 * a session of tool calls costs one small request each instead of the whole
 * history every time. `seq` is the server's order and the only true one. */
const cache = { events: [], seq: 0, seen: new Set() };

async function pull() {
  for (let i = 0; i < 500; i++) {
    const before = cache.seq;
    const r = await api('events.pull', { since: cache.seq });
    const batch = (r.events || []).slice().sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0));
    if (!batch.length) break;
    for (const e of batch) {
      cache.seq = Math.max(cache.seq, Number(e.seq) || 0);
      if (e.eid && cache.seen.has(e.eid)) continue;   // push and pull can both deliver it
      if (e.eid) cache.seen.add(e.eid);
      cache.events.push(e);
    }
    if (cache.seq <= before) break;                   // a server that never advances
  }
  return cache.events;
}

/** Every event ever written, in order: file order locally, `seq` order on the
 *  shared log. Position in this array is the only ordering anything relies on. */
async function readEvents() {
  if (REMOTE) return pull();
  try { return W.parse(fs.readFileSync(LOG, 'utf8')); }
  catch (e) {
    if (e.code === 'ENOENT') return [];   // nothing written yet
    // Anything else — a permission, a bad mount — must not read as "empty
    // workspace", or the agent files everything again on top of it.
    throw new Error(`cannot read the workspace log at ${LOG}: ${e.message}`);
  }
}

/* Locally: one appendFileSync of complete, newline-terminated lines. O_APPEND
 * makes that single write atomic, so processes interleave safely without a
 * lock. Remotely: events.push, which is idempotent by `eid` — so a retry after
 * a timeout cannot double-file a task. Either way the events carry an eid. */
async function appendEvents(events) {
  if (!events || !events.length) return events;
  for (const e of events) if (!e.eid) e.eid = W.id('e');
  if (REMOTE) {
    for (let i = 0; i < events.length; i += 500) await api('events.push', { events: events.slice(i, i + 500) });
    return events;
  }
  fs.mkdirSync(WORK_DIR, { recursive: true });
  fs.appendFileSync(LOG, events.map(e => JSON.stringify(e)).join('\n') + '\n');
  return events;
}

const stateOf = events => {
  const s = W.empty();
  for (const e of events) W.reduce(s, e);
  return s;
};

/** State plus a mark: how many events it was built from. Anything that appears
 *  after the mark landed while this call was thinking. */
async function loadWork() {
  const events = await readEvents();
  return { state: stateOf(events), mark: events.length };
}

/* An agent is a name, not an account: `codex@rog`, `claude-code@mbp`. Include
 * the device when several machines run the same tool, or two of them look like
 * one confused agent. */
const agentOf = args => String(
  args.agent ||
  (REMOTE && CONFIG.agent) ||
  process.env.ATLAS_AGENT ||
  (REMOTE ? `agent@${os.hostname().split('.')[0]}` : 'agent')
).trim() || 'agent';

/** Every write is also a sign of life, so an agent's `doing` stays current
 *  without it having to check in again. Absent `doing` keeps the last one. */
function writeWork(state, agent, events, doing) {
  const prev = state.agents[agent];
  const now = doing === undefined || doing === null ? (prev && prev.doing) || '' : String(doing);
  return appendEvents(events.concat([W.event(agent, 'agent.ping', { agent, doing: now })]));
}

const put = (agent, kind, id, patch) => W.event(agent, kind + '.put', { id, patch });

// ---- validation

function oneOf(value, allowed, what) {
  if (value === undefined || value === null) return value;
  if (!allowed.includes(value)) throw new Error(`${what} must be one of: ${allowed.join(', ')}`);
  return value;
}

function due(value) {
  if (value === undefined || value === null) return value;
  const s = String(value).trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error(`due must be YYYY-MM-DD, got "${s}"`);
  return s;
}

function priority(value) {
  if (value === undefined || value === null) return value;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0 || n > 3) throw new Error('priority must be 0, 1, 2 or 3');
  return n;
}

/* `project` is whatever the agent has to hand: an id, or a name in any case.
 * On the tools that write, a name nobody has used yet is created rather than
 * refused — filing a task should never need a setup step first. An id-shaped
 * string that does not resolve is a mistake, not a new project. */
function findProject(state, ref) {
  const s = String(ref).trim();
  if (state.projects[s]) return state.projects[s];
  const lower = s.toLowerCase();
  return W.sel.projects(state, true).find(p => String(p.name || '').toLowerCase() === lower) || null;
}

function projectId(state, ref, opts = {}) {
  if (ref === undefined || ref === null || ref === '') return null;
  const hit = findProject(state, ref);
  if (hit) return hit.id;
  const s = String(ref).trim();
  if (/^p_[a-z0-9]+$/i.test(s)) throw new Error(`No project with id ${s}. atlas_projects lists what exists.`);
  if (!opts.create) {
    const names = W.sel.projects(state, true).map(p => p.name).join(', ');
    throw new Error(`No project called "${s}". Known projects: ${names || 'none yet'}. atlas_project_add creates one.`);
  }
  const id = W.id('p');
  const e = put(opts.agent, 'project', id, { name: s, status: 'active' });
  opts.events.push(e);
  opts.created.push(s);
  W.reduce(state, e);   // visible to the rest of this call
  return id;
}

// ---- formatting, for an LLM reading the result

function ago(t) {
  const s = Math.max(0, Math.round((Date.now() - Number(t || 0)) / 1000));
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 172800) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

const pname = (state, id) => (state.projects[id] && state.projects[id].name) || null;
const indent = (s, pad) => pad + String(s).replace(/\n/g, '\n' + pad);
const flat = s => String(s == null ? '' : s).replace(/\s+/g, ' ').trim();

function taskLine(state, t) {
  const bits = [t.id, t.status];
  const p = t.projectId && pname(state, t.projectId);
  if (p) bits.push(`[${p}]`);
  if (t.due) bits.push(`due ${t.due}`);
  if (t.priority) bits.push(`p${t.priority}`);
  bits.push(`@${t.assignee || 'me'}`);
  let line = `${bits.join('  ')}  ${t.title}`;
  if (t.notes) line += `\n    ${flat(t.notes).slice(0, 160)}`;
  return line;
}

function msgLine(state, m) {
  const ch = (m.channel || 'general') === 'general' ? 'general' : pname(state, m.channel) || m.channel;
  const tags = [m.kind || 'note'];
  if (m.to) tags.push(`to ${m.to}`);
  if (m.needsReply) tags.push(m.resolved ? 'answered' : 'needs reply');
  else if (m.resolved) tags.push('resolved');
  if (m.replyTo) tags.push(`re ${m.replyTo}`);
  if (m.taskId) tags.push(m.taskId);
  return `${m.id}  ${m.by}  ${ago(m.created)}  #${ch}  (${tags.join(', ')})\n${indent(m.text, '    ')}`;
}

function projectLine(state, p) {
  const { total, done } = W.sel.progress(state, p.id);
  return `${p.id}  ${p.status}  ${p.name} — ${done}/${total} done` + (p.notes ? `\n    ${flat(p.notes).slice(0, 160)}` : '');
}

// ---- notes: a note is Name.note/note.md, anywhere in the library

/** Same rules as the Swift shell's safeName, so a note an agent writes and one
 *  Rohit writes land in the same place. */
function safeName(s) {
  const cleaned = String(s == null ? '' : s).replace(/\//g, '-').replace(/:/g, '-').trim();
  return (cleaned || 'Untitled').slice(0, 80);
}

function insideLib(p) {
  const root = path.resolve(LIB);
  const r = path.resolve(p);
  return r === root || r.startsWith(root + path.sep);
}

function listNotes() {
  ensure();
  return walk(LIB, NOTE_EXT).map(dir => {
    const file = path.join(dir, 'note.md');
    let text = '', modified = null;
    try { text = fs.readFileSync(file, 'utf8'); } catch {}
    try { modified = fs.statSync(file).mtime.toISOString(); } catch {}
    return {
      name: path.basename(dir, '.' + NOTE_EXT),
      folder: path.relative(LIB, path.dirname(dir)) || '.',
      path: dir, file, modified, text,
      first: (text.split('\n').find(l => l.trim()) || '').replace(/^#+\s*/, '').slice(0, 100),
    };
  }).sort((a, b) => (String(a.modified) < String(b.modified) ? 1 : -1));
}

function resolveNote(ref) {
  const s = String(ref == null ? '' : ref).trim();
  if (!s) throw new Error('give a note name, "folder/name", or the path of its .note package');
  const all = listNotes();
  if (s.includes(path.sep)) {
    const dir = s.endsWith('note.md') ? path.dirname(s) : s;
    if (path.isAbsolute(dir)) {
      if (!insideLib(dir)) throw new Error('that path is outside the library');
      const hit = all.find(n => path.resolve(n.path) === path.resolve(dir));
      if (hit) return hit;
    }
  }
  const lower = s.toLowerCase().replace(/\.note$/i, '');
  const hit = all.find(n => n.name.toLowerCase() === lower)
           || all.find(n => `${n.folder}/${n.name}`.toLowerCase() === lower)
           || all.find(n => n.name.toLowerCase().includes(lower));
  if (!hit) throw new Error(`No note called "${s}". atlas_notes lists what exists.`);
  return hit;
}

// ---- search

function boardText(board) {
  const out = [];
  const take = list => {
    for (const k of list || []) {
      for (const key of ['text', 'title', 'body']) if (k[key]) out.push(k[key]);
      if (k.items) out.push(...k.items);
      if (k.children) take(k.children);
    }
  };
  for (const c of board.cards || []) { take(c.components); (c.children || []).forEach(ch => take(ch.components)); }
  return out;
}

function snippet(text, needle) {
  const f = flat(text);
  const i = f.toLowerCase().indexOf(needle);
  if (i < 0) return f.slice(0, 100);
  const from = Math.max(0, i - 40);
  const to = Math.min(f.length, i + needle.length + 60);
  return (from ? '…' : '') + f.slice(from, to) + (to < f.length ? '…' : '');
}

// ---------------------------------------------------------------- tools

const CARD_SCHEMA = {
  type: 'object',
  properties: {
    id: { type: 'string', description: 'Your own handle for this card, used in links and beats.' },
    text: { type: 'string', description: 'Shorthand for a card holding one text component.' },
    fill: { type: 'string', enum: ['white', 'paper', 'butter', 'sky', 'sage', 'blush', 'ink'],
            description: 'Card colour. Mix them — a board of identical white cards reads as a form. ink is a dark card.' },
    background: { type: 'boolean', description: 'Set false for text sitting straight on the canvas.' },
    border: { type: 'boolean' },
    width: { type: 'number', description: 'Card width in points. Defaults to 380. Never set x or y; the app places cards.' },
    components: {
      type: 'array',
      description: 'Components stacked inside the card. Use this rather than text when a card is more than one paragraph.',
      items: {
        type: 'object',
        properties: {
          kind: { type: 'string',
                  enum: ['title', 'headline', 'text', 'bullets', 'checklist', 'toggle', 'quote', 'code', 'image', 'link', 'board', 'widget', 'accordion', 'divider'],
                  description: 'A toggle is a collapsible heading that holds other components in its children.' },
          text: { type: 'string' },
          items: { type: 'array', items: { type: 'string' }, description: 'Lines of a bullet list or a checklist. These reveal one at a time when presenting.' },
          done: { type: 'array', items: { type: 'boolean' }, description: 'For kind "checklist": which lines start ticked, one per item. Omit for an all-unticked list.' },
          media: { type: 'string', description: 'For kind "image": the name returned by atlas_add_image.' },
          file: { type: 'string', description: 'For kind "image": an absolute path to a picture on disk. Simplest way to include images — the board stores a copy itself, so a board with pictures can be made in one call.' },
          body: { type: 'string', description: 'Hidden content of an accordion.' },
          children: { type: 'array', items: { type: 'object' },
                      description: 'Components inside a toggle. Same shape as any component.' },
          size: { type: 'number', description: 'Only set this to deliberately break from the board style.' },
          weight: { type: 'number', enum: [400, 560, 650, 750] },
          tone: { type: 'string', enum: ['ink', 'soft', 'accent'] },
          family: { type: 'string',
                    enum: ['serif', 'sans', 'hand', 'mono'],
                    description: 'Leave unset. The board decides fonts by role; set this only for a deliberate exception.' },
          align: { type: 'string', enum: ['left', 'center', 'right'] },
          reveal: { type: 'boolean', description: 'Give this component its own step when presenting.' },
        },
      },
    },
  },
  required: ['id'],
};

const TOOLS = [
  {
    name: 'atlas_create_board',
    description:
      'Create a finished Atlas board. Give the cards and how they link; the app handles all layout, typography, ' +
      'arrow routing and the walkthrough order. Never provide coordinates. Use one title card with ' +
      'background:false, then body cards, and link them in the order you would explain them. Branch the ' +
      'links where the explanation genuinely branches — the camera pulls back to show a fork.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        folder: { type: 'string', description: 'Folder inside the library, created if missing.' },
        theme: { type: 'string', enum: ['brutalist', 'paper', 'editorial', 'marker'],
                 description: 'Sets colour and typography for the whole board. Do not set fonts per component. ' +
                              'brutalist is flat and heavy, paper is warm and hand-placed, editorial is hairlines ' +
                              'and whitespace, marker is drawn rather than printed.' },
        cards: { type: 'array', items: CARD_SCHEMA },
        links: { type: 'array', description: 'Pairs of card ids, [from, to]. These become arrows and set the order the camera walks.',
                 items: { type: 'array', items: { type: 'string' } } },
        open: { type: 'boolean', description: 'Open it in Atlas when done. Defaults to true.' },
      },
      required: ['name', 'cards'],
    },
  },
  {
    name: 'atlas_add_image',
    description:
      'Put a picture into a board and get back the name to use as an image component\'s "media". ' +
      'Give it a file on disk, or raw base64. Do this first, then add a card with ' +
      '{kind:"image", media:"<the name returned>"}. Writing the same picture twice is free and ' +
      'makes no second copy.',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string', description: 'Board name or path. Defaults to the most recent.' },
        file: { type: 'string', description: 'Absolute path to an image on disk.' },
        data: { type: 'string', description: 'Base64 image bytes, if you have no file.' },
        ext: { type: 'string', description: 'png, jpg, gif, webp. Inferred from the file when not given.' },
      },
    },
  },
  {
    name: 'atlas_list_boards',
    description: 'Every board in the library with its folder, card count and when it last changed.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'atlas_read_board',
    description: 'Read a board in full: cards, components, arrows, and its current revision number. ' +
                 'Read before editing so you refer to real ids.',
    inputSchema: { type: 'object', properties: { board: { type: 'string' } } },
  },
  {
    name: 'atlas_changes_since',
    description: 'What changed on a board since a given revision, and who changed it. Use this to see ' +
                 'what Rohit edited by hand since you last looked, so "tidy up the bit I just changed" means something.',
    inputSchema: {
      type: 'object',
      properties: { board: { type: 'string' }, revision: { type: 'number' } },
      required: ['revision'],
    },
  },
  {
    name: 'atlas_add_cards',
    description: 'Add cards, and optionally links, to an existing board. The app places and arranges them.',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string' },
        cards: { type: 'array', items: CARD_SCHEMA },
        links: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
      },
      required: ['cards'],
    },
  },
  {
    name: 'atlas_edit',
    description:
      'Apply operations to a board: the same operations the app itself emits, so anything you do here ' +
      'can be edited by hand afterwards and read back identically. Types: patchComponent, addComponent, ' +
      'removeComponent, setChrome, deleteCard, createArrow, deleteArrow, setTheme, setBoard.',
    inputSchema: {
      type: 'object',
      properties: {
        board: { type: 'string' },
        ops: { type: 'array', items: { type: 'object' }, description: 'Operation objects, applied in order.' },
      },
      required: ['ops'],
    },
  },
  {
    name: 'atlas_open_board',
    description: 'Open a board in the Atlas app.',
    inputSchema: { type: 'object', properties: { board: { type: 'string' } } },
  },
];

const AGENT = {
  type: 'string',
  description: 'Who you are, e.g. "claude-code" or "codex". Defaults to $ATLAS_AGENT, then "agent". ' +
               'Use the same name every call so Rohit and the other agents can follow one thread of work.',
};
const PROJECT = {
  type: 'string',
  description: 'Project id or name (case-insensitive). Unknown names are created here; unknown ids are an error.',
};
const STATUS = { type: 'string', enum: ['todo', 'doing', 'blocked', 'done'] };

const WORK_TOOLS = [
  {
    name: 'atlas_checkin',
    description:
      'Call this first, before any other work in Atlas. Says who you are and what you are about to do, and ' +
      'returns everything waiting on you: messages addressed to you, replies to questions you asked, the open ' +
      'tasks assigned to you, open-task counts per project, and what the other agents are doing right now. ' +
      'Call it again after a long gap, or whenever you want to know what changed.',
    inputSchema: {
      type: 'object',
      properties: {
        agent: AGENT,
        doing: { type: 'string', description: 'One short line on what you are working on, e.g. "wiring the Tasks screen". Shown to Rohit and to the other agents.' },
      },
    },
  },
  {
    name: 'atlas_post',
    description:
      'Post to the shared message board that Rohit and the other agents read. Use kind "result" when you finish ' +
      'something, "status" for progress worth knowing about, "question" with needs_reply:true when you are blocked ' +
      'on Rohit (it lands on his Home screen), and "note" for anything else. Address another agent with `to`, and ' +
      'answer a message with `reply_to`. Keep it to a line or two; this is a board, not a log.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'The message. One or two lines.' },
        kind: { type: 'string', enum: ['note', 'status', 'question', 'result'], description: 'Defaults to "status".' },
        project: PROJECT,
        to: { type: 'string', description: 'Another agent\'s name, or "me" for Rohit. Leave empty to post to everyone.' },
        needs_reply: { type: 'boolean', description: 'Someone has to answer this. With kind "question" it is how you ask Rohit something — it surfaces on his Home screen until resolved.' },
        reply_to: { type: 'string', description: 'Message id you are answering. The reply joins that message\'s channel and the author is told.' },
        task: { type: 'string', description: 'Task id this message is about.' },
        agent: AGENT,
      },
      required: ['text'],
    },
  },
  {
    name: 'atlas_messages',
    description:
      'Read the message board: every channel by default, or one project\'s channel. Use it to catch up on what ' +
      'Rohit and the other agents have said beyond what atlas_checkin showed you.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project id or name; omit for every channel. Unknown names are an error here — nothing is created by reading.' },
        since: { type: 'string', description: 'ISO timestamp or epoch milliseconds; only newer messages come back.' },
        limit: { type: 'number', description: 'Most recent N messages. Defaults to 30.' },
        agent: AGENT,
      },
    },
  },
  {
    name: 'atlas_resolve',
    description:
      'Mark a message handled, so it stops showing up in check-ins and on Rohit\'s Home. Resolve a question once ' +
      'you have answered it, and a request addressed to you once you have done it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Message id, as shown by atlas_checkin or atlas_messages.' },
        agent: AGENT,
      },
      required: ['id'],
    },
  },
  {
    name: 'atlas_tasks',
    description:
      'List tasks. Open ones by default: filter by project, status or assignee to narrow it. Read this before ' +
      'picking up work, so you claim something real instead of inventing it.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project id or name. Unknown names are an error here.' },
        status: { type: 'string', enum: ['todo', 'doing', 'blocked', 'done'], description: 'Exactly this status. An array of statuses also works.' },
        assignee: { type: 'string', description: '"me" for Rohit, or an agent name. Pass your own name to see your queue.' },
        open: { type: 'boolean', description: 'Defaults to true (everything not done). false lists only completed tasks.' },
        agent: AGENT,
      },
    },
  },
  {
    name: 'atlas_task_add',
    description:
      'File a task, or several at once with `tasks`. Tasks are for work worth tracking across sessions — not for ' +
      'the steps of something you are about to finish anyway. New tasks land on Rohit\'s list unless you set ' +
      '`assignee` to your own agent name. An unknown project name is created for you.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'What has to happen, in one line.' },
        tasks: {
          type: 'array',
          description: 'Several tasks in one call. Each item takes the same fields as this tool and inherits project, assignee, due and priority from the top level when it omits them.',
          items: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              project: PROJECT,
              assignee: { type: 'string' },
              due: { type: 'string', description: 'YYYY-MM-DD' },
              priority: { type: 'number', enum: [0, 1, 2, 3] },
              notes: { type: 'string' },
              status: STATUS,
            },
            required: ['title'],
          },
        },
        project: PROJECT,
        assignee: { type: 'string', description: '"me" (Rohit, the default), your own agent name, or "@Name" for a person.' },
        due: { type: 'string', description: 'YYYY-MM-DD.' },
        priority: { type: 'number', enum: [0, 1, 2, 3], description: '0 none, 3 highest.' },
        notes: { type: 'string', description: 'Detail that does not belong in the title — context, a path, what "done" means.' },
        status: STATUS,
        agent: AGENT,
      },
    },
  },
  {
    name: 'atlas_task_update',
    description:
      'Change a task. Always claim before you start work: `{id, claim:true}` puts your name on it and sets it to ' +
      'doing, and fails if another agent already holds it — pick something else rather than working over them. ' +
      'Set status "done" when you finish. Any field set to null is cleared.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Task id.' },
        claim: { type: 'boolean', description: 'Take this task: assignee becomes you and status becomes doing. Fails if another agent is already on it.' },
        status: { type: 'string', enum: ['todo', 'doing', 'blocked', 'done'], description: 'Use "blocked" and say why in a message rather than leaving it silently stuck.' },
        title: { type: 'string' },
        assignee: { type: ['string', 'null'], description: '"me", an agent name, or "@Name". null unassigns.' },
        due: { type: ['string', 'null'], description: 'YYYY-MM-DD, or null to clear.' },
        priority: { type: ['number', 'null'], enum: [0, 1, 2, 3, null] },
        notes: { type: ['string', 'null'] },
        project: { type: ['string', 'null'], description: 'Project id or name; an unknown name is an error here. null moves it out of its project.' },
        agent: AGENT,
      },
      required: ['id'],
    },
  },
  {
    name: 'atlas_projects',
    description: 'Every project with its status and how many of its tasks are done. Use it to find the right project id or name before filing work.',
    inputSchema: {
      type: 'object',
      properties: {
        include_archived: { type: 'boolean', description: 'Archived projects are hidden by default.' },
        agent: AGENT,
      },
    },
  },
  {
    name: 'atlas_project_add',
    description: 'Start a project. You rarely need this — filing a task or posting with an unknown project name creates one. Use it when you want to set notes or a status up front.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string' },
        status: { type: 'string', enum: ['active', 'paused', 'done', 'archived'], description: 'Defaults to active.' },
        notes: { type: 'string', description: 'What this project is, in a line or two.' },
        color: { type: 'string' },
        agent: AGENT,
      },
      required: ['name'],
    },
  },
  {
    name: 'atlas_project_update',
    description: 'Rename a project, park it, or mark it done or archived. Any field set to null is cleared.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project id or name (case-insensitive). Must already exist.' },
        name: { type: 'string' },
        status: { type: 'string', enum: ['active', 'paused', 'done', 'archived'] },
        notes: { type: ['string', 'null'] },
        color: { type: ['string', 'null'] },
        agent: AGENT,
      },
      required: ['project'],
    },
  },
  {
    name: 'atlas_notes',
    description: 'Every note in the library with its folder, when it changed and its first line. Notes are plain Markdown — use them for anything longer than a message: a decision record, a design, a handover.',
    inputSchema: {
      type: 'object',
      properties: {
        folder: { type: 'string', description: 'Only notes in this folder of the library (and below it).' },
        limit: { type: 'number', description: 'Defaults to 50, most recently changed first.' },
        agent: AGENT,
      },
    },
  },
  {
    name: 'atlas_note_read',
    description: 'Read a note in full. Do this before atlas_note_write with append:false, so you do not overwrite something you have not seen.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Note name, "folder/name", or the path of its .note package.' },
        agent: AGENT,
      },
      required: ['name'],
    },
  },
  {
    name: 'atlas_note_write',
    description:
      'Write a note: creates it, or replaces it, or with append:true adds to the end. Markdown — headings, ' +
      'bullets, `- [ ]` checklists, quotes, fenced code. Prefer append for a running log, and read the note first ' +
      'if you are replacing one you did not write.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The note\'s title; it becomes the file name.' },
        folder: { type: 'string', description: 'Folder inside the library, created if missing. Paths outside the library are refused.' },
        text: { type: 'string', description: 'Markdown body.' },
        append: { type: 'boolean', description: 'Add to the end of an existing note instead of replacing it.' },
        agent: AGENT,
      },
      required: ['name', 'text'],
    },
  },
  {
    name: 'atlas_search',
    description: 'Search everything at once — note text, board cards, task titles and notes, messages — for a word or phrase. Use it before asking Rohit or another agent whether something exists.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Case-insensitive substring. One distinctive word beats a sentence.' },
        limit: { type: 'number', description: 'Results per category. Defaults to 8.' },
        agent: AGENT,
      },
      required: ['query'],
    },
  },
  {
    name: 'atlas_summon',
    description:
      'Start another agent on another of Rohit\'s devices — the one with the right checkout, or simply a spare ' +
      'machine. Use it for work that belongs somewhere else, or that can run while you carry on. atlas_checkin ' +
      'lists who can be summoned; an offline one still picks the run up when its device is back. Write the prompt ' +
      'in full, as Rohit would: the agent that wakes up has none of your context.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Agent and device, as shown by atlas_checkin, e.g. "codex@rog".' },
        prompt: { type: 'string', description: 'The whole instruction. Self-contained — say which repo, which files, and what "done" looks like.' },
        task: { type: 'string', description: 'Task id this run is for. The summoned agent is told to claim it.' },
        project: PROJECT,
        cwd: { type: 'string', description: 'Directory to run in, on that device. It must be one that device allows; leave it out to use its default.' },
        agent: AGENT,
      },
      required: ['to', 'prompt'],
    },
  },
  {
    name: 'atlas_runs',
    description: 'How summoned runs are going: status, which device took each one, its exit code and the tail of its output. Check here after atlas_summon rather than asking the other agent.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Only runs addressed to this agent.' },
        status: { type: 'string', enum: ['queued', 'running', 'done', 'failed', 'cancelled'] },
        task: { type: 'string', description: 'Only runs for this task id.' },
        agent: AGENT,
      },
    },
  },
];

function call(name, args) {
  switch (name) {
    case 'atlas_add_image': {
      if (!args.file && !args.data) throw new Error('give either file or data');
      const dir = resolveBoard(args.board);
      const { name: media, bytes } = addMedia(dir, args);
      return `${media}\n${(bytes / 1024).toFixed(0)}KB, stored in ${path.basename(dir)}/media/.\n` +
             `Use it as: {"kind":"image","media":"${media}"}`;
    }

    case 'atlas_list_boards': {
      const all = listBoards();
      if (!all.length) return 'No boards yet.';
      return all.map(b => `${b.folder === '.' ? '' : b.folder + '/'}${b.name} — ${b.cards} cards — changed ${b.modified}\n  ${b.path}`).join('\n');
    }

    case 'atlas_create_board': {
      ensure();
      const folder = args.folder ? path.join(LIB, args.folder) : LIB;
      fs.mkdirSync(folder, { recursive: true });
      const safe = String(args.name).replace(/[/:]/g, '-');
      let dir = path.join(folder, `${safe}.${EXT}`);
      let n = 2;
      while (fs.existsSync(dir)) dir = path.join(folder, `${safe} ${n++}.${EXT}`);
      fs.mkdirSync(dir, { recursive: true });

      const board = emptyBoard(path.basename(dir, '.' + EXT));
      if (args.theme) board.theme = args.theme;

      const key = new Map();
      const ops = [];
      const made = [];
      for (const spec of args.cards || []) {
        const card = makeCard(spec);
        key.set(spec.id, card.id);
        made.push(card);
        ops.push({ type: 'createCard', card });
      }
      const pics = ingestMedia(dir, made);
      for (const [a, b] of args.links || []) {
        const from = key.get(a), to = key.get(b);
        if (from && to) ops.push({ type: 'createArrow', arrow: { id: uid('a'), from: { cardId: from }, to: { cardId: to } } });
      }
      fs.writeFileSync(path.join(dir, 'history.jsonl'), '');
      commit(dir, board, ops, 'Agent created the board');
      if (args.open !== false) openInApp(dir);
      return `Created "${board.name}" with ${args.cards?.length || 0} cards, ${(args.links || []).length} arrows` +
             `${pics ? ` and ${pics} image${pics === 1 ? '' : 's'}` : ''}.\n${dir}\n` +
             `Layout is assigned by the app when it opens the board.`;
    }

    case 'atlas_read_board': {
      const dir = resolveBoard(args.board);
      const board = readBoard(dir);
      const rev = readHistory(dir).length;
      const lines = board.cards.map(c => {
        const bits = c.components.map(k =>
          `${k.kind}${k.items ? `[${k.items.length}]` : ''}: ${JSON.stringify((k.text || k.items?.join(' / ') || k.title || '').slice(0, 90))}`);
        return `- ${c.id}  fill=${c.chrome.fill}${c.chrome.background ? '' : ' (no background)'}\n    ${bits.join('\n    ')}`;
      });
      const byId = new Map(board.cards.map(c => [c.id, c]));
      const label = id => JSON.stringify((byId.get(id)?.components?.[0]?.text || id).slice(0, 34));
      const arrows = (board.arrows || []).map(a => `- ${label(a.from.cardId)} -> ${label(a.to.cardId)}`);
      return `${board.name}  (revision ${rev}, theme ${board.theme})\n\nCards:\n${lines.join('\n')}\n\nArrows:\n${arrows.join('\n') || '- none'}`;
    }

    case 'atlas_changes_since': {
      const dir = resolveBoard(args.board);
      const hist = readHistory(dir);
      const fresh = hist.slice(args.revision);
      if (!fresh.length) return `No changes since revision ${args.revision}. Current revision is ${hist.length}.`;
      const rows = fresh.map((e, i) =>
        `${args.revision + i + 1}. [${e.by}] ${e.label} — ${e.op?.type}${e.op?.cardId ? ' ' + e.op.cardId : ''}`);
      return `${fresh.length} change(s) since revision ${args.revision}, now at ${hist.length}:\n${rows.join('\n')}`;
    }

    case 'atlas_add_cards': {
      const dir = resolveBoard(args.board);
      const board = readBoard(dir);
      const key = new Map();
      const ops = [];
      const made = [];
      for (const spec of args.cards || []) {
        const card = makeCard(spec);
        key.set(spec.id, card.id);
        made.push(card);
        ops.push({ type: 'createCard', card });
      }
      ingestMedia(dir, made);
      for (const [a, b] of args.links || []) {
        const from = key.get(a) || a, to = key.get(b) || b;
        ops.push({ type: 'createArrow', arrow: { id: uid('a'), from: { cardId: from }, to: { cardId: to } } });
      }
      const n = commit(dir, board, ops, 'Agent added cards');
      return `Added ${args.cards?.length || 0} cards to "${board.name}" (${n} operations). The app places them.`;
    }

    case 'atlas_edit': {
      const dir = resolveBoard(args.board);
      const board = readBoard(dir);
      const n = commit(dir, board, args.ops || [], 'Agent edit');
      return `Applied ${n} operation(s) to "${board.name}". Revision is now ${readHistory(dir).length}.`;
    }

    case 'atlas_open_board': {
      const dir = resolveBoard(args.board);
      openInApp(dir);
      return `Opened ${path.basename(dir, '.' + EXT)}.`;
    }

    default:
      return workCall(name, args);
  }
}

// ---------------------------------------------------------------- workspace tools

function sinceMs(v) {
  if (v === undefined || v === null || v === '') return 0;
  if (typeof v === 'number') return v;
  const s = String(v).trim();
  if (/^\d+$/.test(s)) return Number(s);
  const t = Date.parse(s);
  if (Number.isNaN(t)) throw new Error(`since must be an ISO timestamp or epoch milliseconds, got "${s}"`);
  return t;
}

/** Fields shared by task add and update. Present-and-null means clear. */
function taskPatch(spec, state, opts) {
  const patch = {};
  if (spec.title !== undefined) {
    const title = String(spec.title == null ? '' : spec.title).trim();
    if (!title) throw new Error('a task needs a title');
    patch.title = title;
  }
  if (spec.status !== undefined) patch.status = oneOf(spec.status, W.TASK_STATUS, 'status');
  if (spec.assignee !== undefined) patch.assignee = spec.assignee === null ? null : String(spec.assignee).trim() || null;
  if (spec.due !== undefined) patch.due = spec.due === null ? null : due(spec.due);
  if (spec.priority !== undefined) patch.priority = spec.priority === null ? null : priority(spec.priority);
  if (spec.notes !== undefined) patch.notes = spec.notes === null ? null : String(spec.notes);
  if (spec.project !== undefined) patch.projectId = spec.project === null ? null : projectId(state, spec.project, opts);
  return patch;
}

const held = (id, task, holder) =>
  `${holder} is already working on ${id} ("${task.title}"). Pick up something else, ` +
  `or ask first with atlas_post {to:"${holder}", text:"…"}.`;

/* Two agents can bid for the same task in the same moment: both read it free,
 * both append. Position decides it — the first bid after the state each of them
 * read is the winner — so after writing, read again and look at the bids that
 * landed alongside yours. Returns the winning event when you lost. */
async function settleClaim(id, mark, eid) {
  const events = await readEvents();
  const bids = events.slice(mark).filter(e => e.claim && e.ev === 'task.put' && e.id === id);
  const first = bids[0];
  return !first || first.eid === eid ? null : first;
}

function summonHint(state, to) {
  const can = W.sel.summonable(state);
  const hit = can.find(a => a.agent === to);
  if (!hit) {
    return `Warning: nothing has offered to start "${to}", so this run waits until a device does.` +
           (can.length ? ` Summonable now: ${can.map(a => `${a.agent}${a.online ? '' : ' (offline)'}`).join(', ')}.`
                       : ' No device is currently offering any agent.');
  }
  if (!hit.online) return `Warning: ${to} is offline (last seen ${ago(hit.t)}). It picks the run up when its device is back, unless it expires first.`;
  return '';
}

function runLine(state, r) {
  const bits = [r.id, r.status, `to ${r.to}`];
  if (r.device) bits.push(`on ${r.device}`);
  if (r.exit !== undefined && r.exit !== null) bits.push(`exit ${r.exit}`);
  if (r.taskId) bits.push(r.taskId);
  if (r.status === 'queued' && r.expires && r.expires < Date.now()) bits.push('EXPIRED');
  let line = `${bits.join('  ')}  ${ago(r.created)}\n    ${flat(r.prompt).slice(0, 140)}`;
  if (r.tail) line += `\n    tail: ${flat(r.tail).slice(-400)}`;
  return line;
}

async function workCall(name, args) {
  switch (name) {

    case 'atlas_checkin': {
      const agent = agentOf(args);
      const { state } = await loadWork();
      await writeWork(state, agent, [], args.doing);

      const all = W.sel.messages(state);
      const mine = W.sel.forAgent(state, agent);
      const own = new Set(all.filter(m => m.by === agent).map(m => m.id));
      const replies = all.filter(m => m.replyTo && own.has(m.replyTo) && m.by !== agent && !m.resolved);
      const queue = W.sel.tasks(state, { assignee: agent, open: true });

      const out = [`${agent} — checked in${args.doing ? `: ${args.doing}` : ''}.`, ''];

      out.push(mine.length ? `Messages for you (${mine.length}):` : 'Messages for you: none.');
      mine.forEach(m => out.push(indent(msgLine(state, m), '  ')));

      if (replies.length) {
        out.push('', `Replies to you (${replies.length}):`);
        replies.forEach(m => out.push(indent(msgLine(state, m), '  ')));
      }

      out.push('', queue.length ? `Your open tasks (${queue.length}):` : 'Your open tasks: none — pick one up below or ask Rohit.');
      queue.forEach(t => out.push(indent(taskLine(state, t), '  ')));

      const open = W.sel.tasks(state, { open: true });
      const counts = new Map();
      for (const t of open) {
        const k = t.projectId || '';
        counts.set(k, (counts.get(k) || 0) + 1);
      }
      const byProject = [...counts.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([id, n]) => `${id ? pname(state, id) || id : 'no project'} ${n}`);
      out.push('', `Open tasks (${open.length} total): ${byProject.join(' · ') || 'none'}`);

      const others = Object.values(state.agents)
        .filter(a => a.agent !== agent && Date.now() - Number(a.t || 0) < DAY)
        .sort((a, b) => b.t - a.t);
      if (others.length) {
        out.push('', 'Other agents (last 24h):');
        others.forEach(a => out.push(`  ${a.agent} — ${ago(a.t)}${a.doing ? ` — ${a.doing}` : ''}`));
      }

      const can = W.sel.summonable(state).filter(a => a.agent !== agent);
      if (can.length) {
        out.push('', 'Can be summoned (atlas_summon):');
        can.forEach(a => out.push(`  ${a.agent} — ${a.online ? 'online' : `offline, last seen ${ago(a.t)}`}`));
      }

      const running = W.sel.runs(state, { status: ['queued', 'running'] });
      if (running.length) out.push('', `Runs in flight: ${running.map(r => `${r.id} ${r.status} → ${r.to}`).join(' · ')}`);

      out.push('',
        'Claim before you work: atlas_task_update {id:"t_…", claim:true}. Finished: atlas_post {kind:"result", …}.',
        'Blocked on Rohit: atlas_post {kind:"question", needs_reply:true}. Handled something? atlas_resolve {id:"m_…"}.',
        `Workspace: ${WHERE}.`);
      return out.join('\n');
    }

    case 'atlas_post': {
      const agent = agentOf(args);
      const { state } = await loadWork();
      const text = String(args.text == null ? '' : args.text).trim();
      if (!text) throw new Error('text is required');

      const events = [], created = [];
      const kind = oneOf(args.kind, W.MSG_KINDS, 'kind') || 'status';
      let parent = null;
      if (args.reply_to) {
        parent = state.messages[args.reply_to];
        if (!parent) throw new Error(`No message ${args.reply_to}. atlas_messages lists ids.`);
      }
      const pid = projectId(state, args.project, { create: true, agent, events, created });
      // An explicit project wins; otherwise a reply stays in its parent's channel.
      const channel = pid || (parent ? parent.channel || 'general' : 'general');

      const patch = { channel, text, kind };
      if (args.to) patch.to = String(args.to).trim();
      if (args.needs_reply) patch.needsReply = true;
      if (parent) patch.replyTo = parent.id;
      if (args.task) {
        if (!state.tasks[args.task]) throw new Error(`No task ${args.task}. atlas_tasks lists ids.`);
        patch.taskId = args.task;
      }
      const id = W.id('m');
      events.push(put(agent, 'msg', id, patch));
      await writeWork(state, agent, events);

      const where = channel === 'general' ? 'general' : pname(state, channel) || channel;
      return [
        `Posted ${id} to #${where} as ${kind}${patch.to ? `, addressed to ${patch.to}` : ''}${parent ? `, replying to ${parent.id}` : ''}.`,
        created.length ? `Created project "${created.join('", "')}".` : '',
        patch.needsReply ? 'Flagged for a reply — it is on Rohit\'s Home screen until someone resolves it.' : '',
      ].filter(Boolean).join('\n');
    }

    case 'atlas_messages': {
      const { state } = await loadWork();
      const channel = args.project ? projectId(state, args.project) : undefined;
      const from = sinceMs(args.since);
      const limit = Math.max(1, Math.min(200, Number(args.limit) || 30));
      const msgs = W.sel.messages(state, channel).filter(m => Number(m.created || 0) > from);
      const shown = msgs.slice(-limit);
      if (!shown.length) return channel ? `No messages in #${pname(state, channel) || channel}.` : 'No messages yet.';
      const head = `${shown.length} message(s)${channel ? ` in #${pname(state, channel) || channel}` : ''}` +
                   `${msgs.length > shown.length ? `, most recent ${limit} of ${msgs.length}` : ''}:`;
      return head + '\n' + shown.map(m => msgLine(state, m)).join('\n');
    }

    case 'atlas_resolve': {
      const agent = agentOf(args);
      const { state } = await loadWork();
      const m = state.messages[args.id];
      if (!m) throw new Error(`No message ${args.id}. atlas_messages lists ids.`);
      if (m.resolved) return `${args.id} was already resolved.`;
      await writeWork(state, agent, [put(agent, 'msg', args.id, { resolved: true })]);
      return `Resolved ${args.id} ("${flat(m.text).slice(0, 60)}").`;
    }

    case 'atlas_tasks': {
      const { state } = await loadWork();
      const filter = {};
      if (args.project !== undefined) filter.projectId = projectId(state, args.project);
      if (args.status !== undefined) {
        const list = [].concat(args.status);
        list.forEach(s => oneOf(s, W.TASK_STATUS, 'status'));
        filter.status = list;
      }
      if (args.assignee !== undefined) filter.assignee = String(args.assignee).trim();
      if (args.open !== undefined) filter.open = !!args.open;
      else if (filter.status === undefined) filter.open = true;   // the useful default

      const tasks = W.sel.tasks(state, filter);
      if (!tasks.length) return 'No tasks match. atlas_task_add files one; drop the filters to see more.';
      return `${tasks.length} task(s):\n` + tasks.map(t => taskLine(state, t)).join('\n');
    }

    case 'atlas_task_add': {
      const agent = agentOf(args);
      const { state } = await loadWork();
      const raw = Array.isArray(args.tasks) ? args.tasks
                : Array.isArray(args.title) ? args.title
                : [args];
      if (!raw.length) throw new Error('nothing to add');

      const events = [], created = [], made = [];
      for (const item of raw) {
        const one = typeof item === 'string' ? { title: item } : (item || {});
        // Items in `tasks` inherit the call's defaults for anything they omit.
        const spec = one === args ? one : {
          project: one.project !== undefined ? one.project : args.project,
          assignee: one.assignee !== undefined ? one.assignee : args.assignee,
          due: one.due !== undefined ? one.due : args.due,
          priority: one.priority !== undefined ? one.priority : args.priority,
          notes: one.notes,
          status: one.status,
          title: one.title,
        };
        if (spec.title === undefined) throw new Error('every task needs a title');
        const patch = taskPatch(spec, state, { create: true, agent, events, created });
        if (!patch.status) patch.status = 'todo';
        const id = W.id('t');
        const e = put(agent, 'task', id, patch);
        events.push(e);
        W.reduce(state, e);
        made.push(id);
      }
      await writeWork(state, agent, events);
      return [
        `Added ${made.length} task(s):`,
        ...made.map(id => taskLine(state, state.tasks[id])),
        created.length ? `\nCreated project "${created.join('", "')}" along the way.` : '',
        '\nClaim one before you work on it: atlas_task_update {id:"' + made[0] + '", claim:true}.',
      ].filter(Boolean).join('\n');
    }

    case 'atlas_task_update': {
      const agent = agentOf(args);
      // Read here, immediately before the write: a claim is only worth anything
      // against the log as it is now, not as it was a call ago.
      const { state, mark } = await loadWork();
      const task = state.tasks[args.id];
      if (!task) throw new Error(`No task ${args.id}. atlas_tasks lists ids.`);

      const patch = taskPatch(args, state, { create: false });

      if (args.claim) {
        const holder = task.assignee;
        if (holder && holder !== 'me' && holder !== agent && task.status === 'doing') throw new Error(held(args.id, task, holder));
        patch.assignee = agent;
        if (patch.status === undefined) patch.status = 'doing';
      }
      if (!Object.keys(patch).length) throw new Error('nothing to change — pass claim, status, title, assignee, due, priority, notes or project');

      const e = put(agent, 'task', args.id, patch);
      if (args.claim) e.claim = true;                       // a bid, for the race below
      await writeWork(state, agent, [e]);
      W.reduce(state, e);

      if (args.claim) {
        const lost = await settleClaim(args.id, mark, e.eid);
        if (lost) {
          const winner = lost.by;
          // Put it back to whoever got there first, or replay would hand the
          // task to whoever wrote last — precisely the wrong one.
          await appendEvents([Object.assign(
            put(agent, 'task', args.id, { assignee: winner, status: lost.patch.status || 'doing' }),
            { fix: true })]);
          throw new Error(held(args.id, task, winner) + ' It claimed the task a moment before you did.');
        }
      }
      const done = patch.status === 'done' ? '\nPost what came of it: atlas_post {kind:"result", text:"…"}.' : '';
      return `${args.claim ? `Claimed by ${agent}. ` : ''}Updated:\n${taskLine(state, state.tasks[args.id])}${done}`;
    }

    case 'atlas_projects': {
      const { state } = await loadWork();
      const list = W.sel.projects(state, !!args.include_archived);
      if (!list.length) return 'No projects yet. One is created for you the first time you file a task with a new project name.';
      return `${list.length} project(s):\n` + list.map(p => projectLine(state, p)).join('\n');
    }

    case 'atlas_project_add': {
      const agent = agentOf(args);
      const { state } = await loadWork();
      const name = String(args.name == null ? '' : args.name).trim();
      if (!name) throw new Error('name is required');
      const existing = findProject(state, name);
      if (existing) return `"${existing.name}" already exists:\n${projectLine(state, existing)}`;
      const patch = { name, status: oneOf(args.status, W.PROJECT_STATUS, 'status') || 'active' };
      if (args.notes !== undefined) patch.notes = args.notes === null ? null : String(args.notes);
      if (args.color !== undefined) patch.color = args.color === null ? null : String(args.color);
      const id = W.id('p');
      const e = put(agent, 'project', id, patch);
      await writeWork(state, agent, [e]);
      W.reduce(state, e);
      return `Created project ${id}:\n${projectLine(state, state.projects[id])}`;
    }

    case 'atlas_project_update': {
      const agent = agentOf(args);
      const { state } = await loadWork();
      const id = projectId(state, args.project);
      if (!id) throw new Error('project is required');
      const patch = {};
      if (args.name !== undefined) {
        const n = String(args.name == null ? '' : args.name).trim();
        if (!n) throw new Error('a project needs a name');
        patch.name = n;
      }
      if (args.status !== undefined) patch.status = oneOf(args.status, W.PROJECT_STATUS, 'status');
      if (args.notes !== undefined) patch.notes = args.notes === null ? null : String(args.notes);
      if (args.color !== undefined) patch.color = args.color === null ? null : String(args.color);
      if (!Object.keys(patch).length) throw new Error('nothing to change — pass name, status, notes or color');
      const e = put(agent, 'project', id, patch);
      await writeWork(state, agent, [e]);
      W.reduce(state, e);
      return `Updated:\n${projectLine(state, state.projects[id])}`;
    }

    case 'atlas_notes': {
      let notes = listNotes();
      if (args.folder) {
        const want = path.relative(LIB, path.resolve(LIB, String(args.folder)));
        notes = notes.filter(n => n.folder === want || n.folder.startsWith(want + path.sep));
      }
      if (!notes.length) return 'No notes yet. atlas_note_write creates one.';
      const limit = Math.max(1, Math.min(500, Number(args.limit) || 50));
      const shown = notes.slice(0, limit);
      return `${shown.length} note(s)${notes.length > shown.length ? ` of ${notes.length}` : ''}:\n` +
        shown.map(n => `${n.folder === '.' ? '' : n.folder + '/'}${n.name} — ${n.modified || 'never'}\n` +
                       `    ${n.first || '(empty)'}\n    ${n.path}`).join('\n');
    }

    case 'atlas_note_read': {
      const note = resolveNote(args.name !== undefined ? args.name : (args.note !== undefined ? args.note : args.path));
      return `${note.name}  (${note.folder === '.' ? 'library root' : note.folder}, changed ${note.modified || 'never'})\n` +
             `${note.file}\n\n${note.text}`;
    }

    case 'atlas_note_write': {
      const agent = agentOf(args);
      ensure();
      const name = safeName(args.name);
      const asked = args.folder ? String(args.folder) : '';
      const folder = asked ? path.resolve(LIB, asked) : LIB;
      if (!insideLib(folder)) throw new Error(`folder "${asked}" is outside the library — notes live under ${LIB}`);
      const dir = path.join(folder, `${name}.${NOTE_EXT}`);
      if (!insideLib(dir)) throw new Error('that note path is outside the library');
      const file = path.join(dir, 'note.md');
      const existed = fs.existsSync(file);

      let text = String(args.text == null ? '' : args.text);
      if (!text.endsWith('\n')) text += '\n';
      fs.mkdirSync(dir, { recursive: true });

      if (args.append && existed) {
        const prev = fs.readFileSync(file, 'utf8');
        const gap = !prev || prev.endsWith('\n\n') ? '' : prev.endsWith('\n') ? '\n' : '\n\n';
        fs.appendFileSync(file, gap + text);
      } else {
        // Temp + rename: the app may be reading this file, and half a note on
        // disk is worse than the old one.
        const tmp = path.join(dir, `.note.md.${process.pid}.tmp`);
        fs.writeFileSync(tmp, text);
        fs.renameSync(tmp, file);
      }
      // Not a log event, but still a sign of life for the other agents.
      const { state } = await loadWork();
      await writeWork(state, agent, []);

      const what = args.append && existed ? 'Appended to' : existed ? 'Rewrote' : 'Created';
      const bytes = fs.statSync(file).size;
      return `${what} "${name}" (${bytes} bytes).\n${file}` +
             (name !== String(args.name || '').trim() ? `\nName was sanitised to "${name}".` : '');
    }

    case 'atlas_search': {
      const q = String(args.query == null ? '' : args.query).trim();
      if (!q) throw new Error('query is required');
      const needle = q.toLowerCase();
      const cap = Math.max(1, Math.min(50, Number(args.limit) || 8));
      const { state } = await loadWork();
      const out = [];
      let total = 0;

      // Notes and boards are files: searchable only where the library is.
      if (libHere()) {
        const notes = listNotes().filter(n => `${n.name}\n${n.text}`.toLowerCase().includes(needle));
        if (notes.length) {
          total += notes.length;
          out.push(`Notes (${notes.length}):`);
          notes.slice(0, cap).forEach(n => out.push(
            `  ${n.folder === '.' ? '' : n.folder + '/'}${n.name} — ${snippet(n.text, needle)}\n    ${n.path}`));
        }

        const boards = [];
        for (const b of listBoards()) {
          let lines = [];
          try { lines = boardText(readBoard(b.path)); } catch { continue; }
          const hits = lines.filter(l => String(l).toLowerCase().includes(needle));
          if (hits.length || b.name.toLowerCase().includes(needle)) boards.push({ b, hit: hits[0] || b.name });
        }
        if (boards.length) {
          total += boards.length;
          out.push(`Boards (${boards.length}):`);
          boards.slice(0, cap).forEach(({ b, hit }) => out.push(`  ${b.name} — ${snippet(hit, needle)}\n    ${b.path}`));
        }
      }

      const tasks = W.sel.tasks(state, {}).filter(t => `${t.title}\n${t.notes || ''}`.toLowerCase().includes(needle));
      if (tasks.length) {
        total += tasks.length;
        out.push(`Tasks (${tasks.length}):`);
        tasks.slice(0, cap).forEach(t => out.push(indent(taskLine(state, t), '  ')));
      }

      const msgs = W.sel.messages(state).filter(m => String(m.text || '').toLowerCase().includes(needle));
      if (msgs.length) {
        total += msgs.length;
        out.push(`Messages (${msgs.length}):`);
        msgs.slice(-cap).forEach(m => out.push(indent(msgLine(state, m), '  ')));
      }

      const only = libHere() ? '' : '\n(Notes and boards were not searched: the library is not on this machine.)';
      if (!total) return `Nothing matched "${q}". Try one distinctive word, or a different spelling.${only}`;
      return `${total} hit(s) for "${q}":\n` + out.join('\n') + only;
    }

    case 'atlas_summon': {
      const agent = agentOf(args);
      const { state } = await loadWork();
      const to = String(args.to == null ? '' : args.to).trim();
      const prompt = String(args.prompt == null ? '' : args.prompt).trim();
      if (!to) throw new Error('to is required — the agent to start, e.g. "codex@rog". atlas_checkin lists who can be summoned.');
      if (!prompt) throw new Error('prompt is required — say what you want it to do, in full, as if you were Rohit asking.');

      const events = [], created = [];
      const patch = { to, prompt, status: 'queued', expires: Date.now() + DAY };
      if (args.task !== undefined && args.task !== null) {
        if (!state.tasks[args.task]) throw new Error(`No task ${args.task}. atlas_tasks lists ids.`);
        patch.taskId = args.task;
      }
      if (args.project !== undefined && args.project !== null) {
        patch.projectId = projectId(state, args.project, { create: true, agent, events, created });
      }
      if (args.cwd) patch.cwd = String(args.cwd);

      const id = W.id('r');
      events.push(put(agent, 'run', id, patch));
      // Queued either way: a device that is asleep now picks it up when it wakes.
      const warn = summonHint(state, to);
      await writeWork(state, agent, events);
      return [
        `Queued ${id}: ${to} will be asked to "${flat(prompt).slice(0, 90)}".`,
        patch.taskId ? `About task ${patch.taskId}.` : '',
        created.length ? `Created project "${created.join('", "')}".` : '',
        warn,
        `Check on it with atlas_runs {to:"${to}"}. It expires in 24h if nothing picks it up.`,
      ].filter(Boolean).join('\n');
    }

    case 'atlas_runs': {
      const { state } = await loadWork();
      const f = {};
      if (args.to !== undefined) f.to = String(args.to).trim();
      if (args.status !== undefined) {
        const list = [].concat(args.status);
        list.forEach(s => oneOf(s, W.RUN_STATUS, 'status'));
        f.status = list;
      }
      if (args.task !== undefined) f.taskId = String(args.task).trim();
      const runs = W.sel.runs(state, f).slice(-30);
      if (!runs.length) return 'No runs match. atlas_summon starts one.';
      return `${runs.length} run(s), oldest first:\n` + runs.map(r => runLine(state, r)).join('\n');
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------- transport

const send = m => process.stdout.write(JSON.stringify(m) + '\n');

/* What an agent is told before it has called anything. Short on purpose: the
 * rest is in the tool descriptions, where it is read at the moment it matters. */
const INSTRUCTIONS =
  'Atlas is Rohit\'s workspace: notes, boards, projects, tasks and a message board that he and several agents ' +
  'share, across all of his devices. Start every work session with atlas_checkin, giving your agent name ' +
  '(include the device when there may be more than one of you, like codex@rog) and one line on what you are ' +
  'doing; it tells you what is waiting for you. Claim a task with atlas_task_update {claim:true} before working ' +
  'on it, and never work on one another agent holds. Post a result when you finish, and a question with ' +
  'needs_reply when you are blocked on Rohit. Use atlas_summon to put work on another device. Keep messages ' +
  'short, and do not create tasks for trivial steps.';

/* Tool calls run one at a time. With the shared workspace a call has awaits in
 * the middle of read-decide-write, and two of them interleaved in one process
 * would race each other for no reason. */
let queue = Promise.resolve();
function serial(fn) {
  const run = queue.then(fn, fn);
  queue = run.then(() => {}, () => {});
  return run;
}

function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'atlas', version: '0.3.0' },
      instructions: INSTRUCTIONS,
    }});
  }
  if (method?.startsWith('notifications/')) return;
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: WORK_TOOLS.concat(TOOLS) } });

  if (method === 'tools/call') {
    return serial(() => call(params.name, params.arguments || {})).then(
      text => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } }),
      err => send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true } }));
  }
  if (id !== undefined) send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown method: ${method}` } });
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    try { handle(JSON.parse(line)); } catch { /* ignore malformed input */ }
  }
});
// Let whatever is mid-flight finish writing its reply before going.
process.stdin.on('end', () => { queue.then(() => process.exit(0), () => process.exit(0)); });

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

// ---------------------------------------------------------------- library

const ensure = () => fs.mkdirSync(LIB, { recursive: true });

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === '.atlas' || name.startsWith('.')) continue;
    const p = path.join(dir, name);
    if (!fs.statSync(p).isDirectory()) continue;
    if (name.endsWith('.' + EXT)) out.push(p); else walk(p, out);
  }
  return out;
}

function listBoards() {
  ensure();
  return walk(LIB).map(p => {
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
      throw new Error(`Unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------- transport

const send = m => process.stdout.write(JSON.stringify(m) + '\n');

function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return send({ jsonrpc: '2.0', id, result: {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'atlas', version: '0.1.0' },
    }});
  }
  if (method?.startsWith('notifications/')) return;
  if (method === 'tools/list') return send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });

  if (method === 'tools/call') {
    try {
      const text = call(params.name, params.arguments || {});
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }] } });
    } catch (err) {
      return send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true } });
    }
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
process.stdin.on('end', () => process.exit(0));

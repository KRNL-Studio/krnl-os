/* Atlas — the application.
 *
 * Everything on the canvas is a card. A card is chrome plus an ordered list of
 * components, plus optionally other cards. There are no card types, no presets
 * that double as identity, and no second layout engine: the browser measures,
 * and that measurement is the only truth about how big anything is.
 *
 * Every change is an Op. Controls emit them, undo applies their inverses, and an
 * agent will emit exactly the same ones. Nothing else writes to the model.
 */

// ---------------------------------------------------------------- constants

const DEFAULT_W = 380;          // every new card starts the same width
const MIN_W = 180, MIN_H = 60;
const GAP = 26;                 // breathing room reflow preserves between cards

const FILLS = {
  white:  '--fill-white',  paper: '--fill-paper', butter: '--fill-butter',
  sky:    '--fill-sky',    sage:  '--fill-sage',  blush:  '--fill-blush',
  ink:    '--fill-ink',
};
const DARK_FILLS = new Set(['ink']);

const THEMES = [
  { id: 'paper', name: 'Paper',  chip: '#F7F6F3', card: '#FFFFFF' },
  { id: 'press', name: 'Press',  chip: '#EDE9E1', card: '#FBF9F4' },
  { id: 'slate', name: 'Slate',  chip: '#16171A', card: '#1E2024' },
];

const KINDS = [
  ['headline',  'Headline'],
  ['text',      'Text'],
  ['bullets',   'Bullet list'],
  ['quote',     'Quote'],
  ['code',      'Code'],
  ['image',     'Image'],
  ['link',      'Link'],
  ['accordion', 'Accordion'],
  ['divider',   'Divider'],
];

const TYPE_DEFAULTS = {
  headline:  { size: 22, weight: 650, family: 'sans',  tone: 'ink'  },
  text:      { size: 15, weight: 400, family: 'sans',  tone: 'ink'  },
  bullets:   { size: 15, weight: 400, family: 'sans',  tone: 'ink'  },
  quote:     { size: 17, weight: 400, family: 'serif', tone: 'soft' },
  code:      { size: 13, weight: 400, family: 'mono',  tone: 'ink'  },
  accordion: { size: 15, weight: 560, family: 'sans',  tone: 'ink'  },
};

const isTextKind = k => k in TYPE_DEFAULTS;

// ---------------------------------------------------------------- model

let seq = 0;
const nid = p => p + (++seq).toString(36) + Math.floor(Math.random() * 1e4).toString(36);

function newCard(o = {}) {
  return {
    id: nid('c'), x: 0, y: 0,
    width:  { mode: 'fixed', value: DEFAULT_W },
    height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [], children: [],
    ...o,
  };
}

function newComponent(kind) {
  const t = TYPE_DEFAULTS[kind] || TYPE_DEFAULTS.text;
  const base = { id: nid('k'), kind, align: 'left', ...t };
  switch (kind) {
    case 'headline':  return { ...base, text: 'Headline' };
    case 'text':      return { ...base, text: 'Write something.' };
    case 'bullets':   return { ...base, items: ['First point', 'Second point'] };
    case 'quote':     return { ...base, text: 'A line worth setting apart.' };
    case 'code':      return { ...base, text: 'atlas.apply(op)' };
    case 'image':     return { ...base, kind: 'image' };
    case 'link':      return { ...base, title: 'A page worth showing', host: 'example.com' };
    case 'accordion': return { ...base, text: 'Reveal on cue', body: 'Beats can open this, and so can a click.', open: false };
    case 'divider':   return { ...base };
    default:          return { ...base, text: '' };
  }
}

function starterBoard() {
  const a = newCard({ x: 60, y: 60, chrome: { background: false, border: false, fill: 'white' },
    width: { mode: 'hug' },
    components: [{ ...newComponent('headline'), text: 'A board about something', size: 34, weight: 700 }] });
  const b = newCard({ x: 60, y: 170, components: [
    { ...newComponent('headline'), text: 'One card, many parts' },
    { ...newComponent('text'), text: 'A card holds components. Whether it shows a background or a border is a property of the card, not a different kind of thing.' },
    { ...newComponent('bullets'), items: ['Headlines and text', 'Bullet lists like this', 'Images, code and links'] },
  ]});
  const c = newCard({ x: 60, y: 520, chrome: { background: true, border: false, fill: 'butter' },
    components: [
      { ...newComponent('text'), text: 'This is the step everyone skips.' },
      newComponent('accordion'),
    ]});
  const d = newCard({ x: 500, y: 170, components: [
    newComponent('image'),
    { ...newComponent('text'), text: 'Screenshots drop straight in.', tone: 'soft', size: 13 },
  ]});
  const e = newCard({ x: 500, y: 520, chrome: { background: true, border: false, fill: 'ink' },
    components: [{ ...newComponent('headline'), text: 'If you cannot cite it, you cannot claim it.' }] });
  return { id: nid('b'), name: 'Untitled board', theme: 'paper', links: [], cards: [a, b, c, d, e] };
}

// ---------------------------------------------------------------- store

const Atlas = {
  board: null,
  sel: { cardId: null, cmpId: null },
  log: [],            // {label, inverse, time, by} — newest last
  redoStack: [],
  historyLoaded: 0,   // how many durable entries we have already replayed
  listeners: [],

  on(fn) { this.listeners.push(fn); },
  emit() { for (const f of this.listeners) f(); },

  find(id, list = this.board.cards, parent = null) {
    for (const c of list) {
      if (c.id === id) return { card: c, parent, list };
      const hit = this.find(id, c.children, c);
      if (hit) return hit;
    }
    return null;
  },
  card(id) { return id ? this.find(id)?.card ?? null : null; },
  component(cardId, cmpId) {
    const c = this.card(cardId);
    return c ? c.components.find(k => k.id === cmpId) ?? null : null;
  },
  get sc() { return this.card(this.sel.cardId); },
  get sk() { return this.component(this.sel.cardId, this.sel.cmpId); },

  select(cardId, cmpId = null) {
    if (this.sel.cardId === cardId && this.sel.cmpId === cmpId) return;
    this.sel = { cardId, cmpId };
    this.emit();
  },

  apply(op, { label, record = true, reflow = true, by = 'user' } = {}) {
    const inverse = OPS[op.type](this, op);
    if (record) {
      const entry = { label: label || LABELS[op.type] || op.type, inverse, time: Date.now(), by };
      this.log.push(entry);
      this.redoStack.length = 0;
      // The durable record. Every operation, forever, append-only.
      Store.appendHistory({ t: entry.time, by, label: entry.label, op, inv: inverse });
    }
    pendingReflow = pendingReflow || reflow;
    this.emit();
    save();
    return inverse;
  },

  undo() {
    const e = this.log.pop();
    if (!e) return false;
    const back = OPS[e.inverse.type](this, e.inverse);
    this.redoStack.push({ label: e.label, inverse: back, time: Date.now() });
    // An undo is itself an operation in the record. Nothing is ever erased from
    // history; the board moves forward to a previous state.
    Store.appendHistory({ t: Date.now(), by: 'user', label: 'Undo ' + e.label, op: e.inverse, inv: back, undo: true });
    pendingReflow = true;
    this.emit(); save();
    return true;
  },

  redo() {
    const e = this.redoStack.pop();
    if (!e) return false;
    const back = OPS[e.inverse.type](this, e.inverse);
    this.log.push({ label: e.label, inverse: back, time: Date.now() });
    Store.appendHistory({ t: Date.now(), by: 'user', label: 'Redo ' + e.label, op: e.inverse, inv: back });
    pendingReflow = true;
    this.emit(); save();
    return true;
  },

  /** Called by the shell before quitting, and before switching boards. */
  flush() { return Store.flushAll(); },

  /** An agent appended to history.jsonl underneath us. Replay only what is new. */
  async externalChange() {
    try {
      if (!Store.path) { Store.log('externalChange: no path'); return; }
      const r = await Store.readBoard(Store.path);
      const entries = Store.parseHistory(r.history);
      Store.log(`externalChange: ${entries.length} entries on disk, ${this.historyLoaded} already applied`);
      if (entries.length <= this.historyLoaded) return;
      const fresh = entries.slice(this.historyLoaded);
      for (const e of fresh) {
        if (!e.op || !OPS[e.op.type]) { Store.log('skipped op: ' + JSON.stringify(e.op && e.op.type)); continue; }
        OPS[e.op.type](this, e.op);
        this.log.push({ label: e.label || 'Change', inverse: e.inv, time: e.t, by: e.by || 'agent' });
      }
      this.historyLoaded = entries.length;
      pendingReflow = true;
      this.emit();
      save();
      flash(fresh.length + ' change' + (fresh.length === 1 ? '' : 's') + ' from an agent');
    } catch (err) {
      Store.log('externalChange error: ' + (err && err.message ? err.message : err));
    }
  },

  /** Step the board back to just after log entry `index`. */
  revertTo(index) {
    while (this.log.length - 1 > index) this.undo();
    flash('Reverted');
  },

  reset() { newBoard(null); },

  menu(cmd) { MENU[cmd]?.(); },
};

const LABELS = {
  setChrome: 'Card style', moveCard: 'Move card', resizeCard: 'Resize card',
  addComponent: 'Add component', removeComponent: 'Remove component',
  moveComponent: 'Reorder component', patchComponent: 'Edit component',
  createCard: 'New card', deleteCard: 'Delete card', setTheme: 'Theme', setBoard: 'Board',
};

const OPS = {
  setChrome(A, op) {
    const c = A.card(op.cardId), before = { ...c.chrome };
    Object.assign(c.chrome, op.patch);
    return { type: 'setChrome', cardId: op.cardId, patch: before };
  },
  moveCard(A, op) {
    const c = A.card(op.cardId), before = { x: c.x, y: c.y };
    c.x = op.x; c.y = op.y;
    return { type: 'moveCard', cardId: op.cardId, ...before };
  },
  resizeCard(A, op) {
    const c = A.card(op.cardId);
    const before = { width: { ...c.width }, height: { ...c.height } };
    if (op.width) c.width = { ...op.width };
    if (op.height) c.height = { ...op.height };
    return { type: 'resizeCard', cardId: op.cardId, ...before };
  },
  addComponent(A, op) {
    const c = A.card(op.cardId);
    const at = op.index == null ? c.components.length : op.index;
    c.components.splice(at, 0, op.component);
    A.sel = { cardId: op.cardId, cmpId: op.component.id };
    return { type: 'removeComponent', cardId: op.cardId, cmpId: op.component.id };
  },
  removeComponent(A, op) {
    const c = A.card(op.cardId);
    const i = c.components.findIndex(k => k.id === op.cmpId);
    if (i < 0) return { type: 'noop' };
    const [gone] = c.components.splice(i, 1);
    if (A.sel.cmpId === op.cmpId) A.sel.cmpId = null;
    return { type: 'addComponent', cardId: op.cardId, index: i, component: gone };
  },
  moveComponent(A, op) {
    const c = A.card(op.cardId);
    const from = c.components.findIndex(k => k.id === op.cmpId);
    if (from < 0) return { type: 'noop' };
    const to = Math.max(0, Math.min(c.components.length - 1, op.to));
    const [k] = c.components.splice(from, 1);
    c.components.splice(to, 0, k);
    return { type: 'moveComponent', cardId: op.cardId, cmpId: op.cmpId, to: from };
  },
  patchComponent(A, op) {
    const k = A.component(op.cardId, op.cmpId);
    if (!k) return { type: 'noop' };
    const before = {};
    for (const key of Object.keys(op.patch)) before[key] = k[key];
    Object.assign(k, op.patch);
    return { type: 'patchComponent', cardId: op.cardId, cmpId: op.cmpId, patch: before };
  },
  createCard(A, op) {
    (op.parentId ? A.card(op.parentId).children : A.board.cards).push(op.card);
    A.sel = { cardId: op.card.id, cmpId: null };
    return { type: 'deleteCard', cardId: op.card.id };
  },
  deleteCard(A, op) {
    const f = A.find(op.cardId);
    if (!f) return { type: 'noop' };
    const i = f.list.indexOf(f.card);
    f.list.splice(i, 1);
    if (A.sel.cardId === op.cardId) A.sel = { cardId: null, cmpId: null };
    return { type: 'createCard', parentId: f.parent?.id ?? null, card: f.card };
  },
  setTheme(A, op) {
    const before = A.board.theme;
    A.board.theme = op.theme;
    document.documentElement.dataset.theme = op.theme;
    return { type: 'setTheme', theme: before };
  },
  setBoard(A, op) {
    const before = {};
    for (const k of Object.keys(op.patch)) before[k] = A.board[k];
    Object.assign(A.board, op.patch);
    return { type: 'setBoard', patch: before };
  },
  noop() { return { type: 'noop' }; },
};

// ---------------------------------------------------------------- persistence
//
// board.json is a cache; history.jsonl is the durable record. Both go through
// Store, which is the only module that knows where anything lives.

function save() { Store.saveBoard(Atlas.board); }

/** Rebuild the in-memory log from the board's durable history. */
function hydrateHistory(text) {
  const entries = Store.parseHistory(text);
  Atlas.log = entries
    .filter(e => e && e.inv)
    .map(e => ({ label: e.label || 'Change', inverse: e.inv, time: e.t || Date.now(), by: e.by || 'user' }));
  Atlas.historyLoaded = entries.length;
  Atlas.redoStack = [];
}

async function openBoard(path) {
  await Store.flushAll();
  const r = await Store.readBoard(path);
  let board = null;
  try { board = JSON.parse(r.board); } catch {}
  if (!board || !Array.isArray(board.cards)) board = starterBoard();
  board.name = r.name || board.name;

  Store.path = r.path;
  Store.name = r.name;
  Atlas.board = board;
  Atlas.sel = { cardId: null, cmpId: null };
  hydrateHistory(r.history);
  document.documentElement.dataset.theme = board.theme || 'paper';
  pendingReflow = true;
  Atlas.emit();
  Store.watch(r.path);
  Store.setTitle(r.name);
  Store.writeSettings({ ...settings, lastBoard: r.path });
  settings.lastBoard = r.path;
  camera.fit();
}

async function newBoard(parent) {
  await Store.flushAll();
  const board = starterBoard();
  const r = await Store.createBoard(parent ?? null, board.name, board);
  await openBoard(r.path);
  flash('New board');
}

// ---------------------------------------------------------------- geometry

/** Read real sizes back out of the DOM. The browser is the only measurer. */
function measure() {
  for (const c of Atlas.board.cards) {
    const el = document.getElementById(c.id);
    if (!el) continue;
    c._w = el.offsetWidth;
    c._h = el.offsetHeight;
  }
}

/**
 * Growth pushes down, never sideways, and only cards whose horizontal range
 * overlaps the one that grew.
 *
 * A general "resolve every overlap" pass is what turns a board to chaos: it
 * cascades in ambiguous directions and overrides deliberate placement. This is
 * deterministic, local and reversible, and it never runs after a manual drag,
 * because a drag is intent.
 */
function reflow() {
  const cards = Atlas.board.cards;
  const overlapX = (a, b) => a.x < b.x + (b._w || 0) && a.x + (a._w || 0) > b.x;

  for (let pass = 0; pass < 4; pass++) {
    let moved = false;
    const order = [...cards].sort((p, q) => p.y - q.y);
    for (let i = 0; i < order.length; i++) {
      const a = order[i];
      for (let j = i + 1; j < order.length; j++) {
        const b = order[j];
        if (!overlapX(a, b)) continue;
        const floor = a.y + (a._h || 0) + GAP;
        if (b.y < floor) { b.y = Math.round(floor); moved = true; }
      }
    }
    if (!moved) break;
  }
}

let pendingReflow = false;

function positionAll() {
  for (const c of Atlas.board.cards) {
    const el = document.getElementById(c.id);
    if (el) { el.style.left = c.x + 'px'; el.style.top = c.y + 'px'; }
  }
}

/** Push every card clear of its neighbours and pull the board back to the origin. */
function tidy() {
  measure(); reflow(); positionAll();
  Atlas.apply({ type: 'setBoard', patch: {} }, { label: 'Tidy board', reflow: false });
  flash('Tidied');
}

// ---------------------------------------------------------------- render

const esc = t => String(t ?? '').replace(/[&<>]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[m]));

function typeStyle(k) {
  if (!isTextKind(k.kind)) return '';
  const fam = { sans: 'var(--font-sans)', serif: 'var(--font-serif)', mono: 'var(--font-mono)' }[k.family] || 'var(--font-sans)';
  return `font-family:${fam};font-size:${k.size}px;font-weight:${k.weight};text-align:${k.align || 'left'};` +
         `line-height:${k.size >= 26 ? 1.18 : 1.5};letter-spacing:${k.size >= 26 ? '-.02em' : '0'}`;
}

function componentHTML(k, selected) {
  const cls = ['cmp', k.kind, 'tone-' + (k.tone || 'ink'), selected ? 'selcmp' : ''].filter(Boolean).join(' ');
  const attr = `class="${cls}" data-k="${k.id}" style="${typeStyle(k)}"`;
  const grip = `<span class="grip">
      <button data-act="up" title="Move up">↑</button>
      <button data-act="down" title="Move down">↓</button>
      <button data-act="rm" title="Remove">✕</button></span>`;

  switch (k.kind) {
    case 'headline': case 'text': case 'quote': case 'code':
      return `<div ${attr}><span contenteditable data-edit="text">${esc(k.text)}</span>${grip}</div>`;
    case 'bullets':
      return `<div ${attr}><ul>${k.items.map((it, i) =>
        `<li><span contenteditable data-edit="items.${i}">${esc(it)}</span></li>`).join('')}</ul>${grip}</div>`;
    case 'image': {
      const src = Store.mediaSrc(k.media);
      return `<div ${attr}>${src ? `<img src="${esc(src)}" alt="">` : '<div class="ph"></div>'}${grip}</div>`;
    }
    case 'divider':
      return `<div ${attr}>${grip}</div>`;
    case 'link':
      return `<div ${attr}><div class="fav"></div><div><b>${esc(k.title)}</b><span>${esc(k.host)}</span></div>${grip}</div>`;
    case 'accordion':
      return `<div ${attr.replace('class="cmp', `class="cmp${k.open ? ' open' : ''}`)}>
        <div class="head" data-acc="${k.id}"><span class="chev">▶</span><span contenteditable data-edit="text">${esc(k.text)}</span></div>
        <div class="body"><div><p>${esc(k.body)}</p></div></div>${grip}</div>`;
    default: return '';
  }
}

function cardHTML(c, nested = false) {
  const chrome = c.chrome.background || c.chrome.border;
  const dark = c.chrome.background && DARK_FILLS.has(c.chrome.fill);
  const cls = ['card',
    c.chrome.background ? 'bg' : '', c.chrome.border ? 'bd' : '',
    chrome ? '' : 'bare', dark ? 'dark' : '',
    Atlas.sel.cardId === c.id ? 'sel' : '',
    c.height.mode === 'fixed' ? 'hfixed' : '',
  ].filter(Boolean).join(' ');

  const style = [
    nested ? '' : `left:${c.x}px`, nested ? '' : `top:${c.y}px`,
    `--fill:var(${FILLS[c.chrome.fill] || FILLS.white})`,
    `--stroke:${dark ? 'rgba(255,255,255,.16)' : 'var(--line)'}`,
    c.width.mode === 'fixed' ? `width:${c.width.value}px` : 'width:max-content;max-width:760px',
    c.height.mode === 'fixed' ? `height:${c.height.value}px` : '',
  ].filter(Boolean).join(';');

  const selected = Atlas.sel.cardId === c.id;
  const kids = c.children.length ? `<div class="kids">${c.children.map(k => cardHTML(k, true)).join('')}</div>` : '';
  const adder = `<div class="adder">
      <button data-add="text">+ Text</button>
      <button data-add="headline">+ Headline</button>
      <button data-add="bullets">+ List</button>
      <button data-add="image">+ Image</button>
      <button data-add="code">+ Code</button>
      <button data-add="divider">+ Divider</button>
    </div>`;
  const handles = selected && !nested
    ? `<div class="rz e" data-rz="e"></div><div class="rz s" data-rz="s"></div><div class="rz se" data-rz="se"></div>`
    : '';

  return `<div id="${c.id}" class="${cls}" data-c="${c.id}" style="${style}">
    ${c.components.map(k => componentHTML(k, selected && Atlas.sel.cmpId === k.id)).join('')}
    ${kids}${adder}${handles}
  </div>`;
}

function render() {
  document.getElementById('viewport').innerHTML = Atlas.board.cards.map(c => cardHTML(c)).join('');
  measure();
  if (pendingReflow) { pendingReflow = false; reflow(); positionAll(); }
  markClipped();
  drawSidebar();
}

/** A card with a forced height must never silently swallow its content. */
function markClipped() {
  for (const c of Atlas.board.cards) {
    if (c.height.mode !== 'fixed') continue;
    const el = document.getElementById(c.id);
    if (el) el.classList.toggle('clipped', el.scrollHeight > el.clientHeight + 2);
  }
}

// ---------------------------------------------------------------- camera

const camera = {
  x: 40, y: 30, z: 1,
  apply() {
    document.getElementById('viewport').style.transform =
      `translate(${this.x}px,${this.y}px) scale(${this.z})`;
    document.getElementById('dots').style.backgroundPosition = `${this.x % 26}px ${this.y % 26}px`;
    const l = document.getElementById('zoomLabel');
    if (l) l.textContent = Math.round(this.z * 100) + '%';
  },
  toBoard(sx, sy) { return { x: (sx - this.x) / this.z, y: (sy - this.y) / this.z }; },
  zoomAt(sx, sy, f) {
    const nz = Math.min(Math.max(this.z * f, 0.15), 4);
    if (nz === this.z) return;
    const b = this.toBoard(sx, sy);
    this.z = nz; this.x = sx - b.x * nz; this.y = sy - b.y * nz;
    this.apply();
  },
  fit() {
    const cs = Atlas.board.cards;
    if (!cs.length) return;
    const side = document.getElementById('side');
    const availW = innerWidth - (side.classList.contains('hidden') ? 40 : side.offsetWidth + 60);
    const availH = innerHeight - 130;

    // At boot the window has not laid out yet and innerWidth reads 0, which made
    // the available width negative and pinned zoom to the 15% floor. Wait for a
    // real viewport rather than fitting to a lie.
    if (availW < 200 || availH < 200) {
      // setTimeout rather than requestAnimationFrame: rAF never fires while the
      // window is hidden or occluded, which would leave the camera unset forever.
      if (this._fitTries === undefined) this._fitTries = 0;
      if (this._fitTries++ < 40) setTimeout(() => this.fit(), 50);
      return;
    }
    this._fitTries = 0;

    measure();
    const x0 = Math.min(...cs.map(c => c.x)), y0 = Math.min(...cs.map(c => c.y));
    const x1 = Math.max(...cs.map(c => c.x + (c._w || 0)));
    const y1 = Math.max(...cs.map(c => c.y + (c._h || 0)));
    const w = Math.max(x1 - x0, 1), hgt = Math.max(y1 - y0, 1);

    this.z = Math.min(Math.max(Math.min(availW / w, availH / hgt), 0.15), 1);
    this.x = 40 - x0 * this.z + Math.max(0, (availW - w * this.z) / 2);
    this.y = 70 - y0 * this.z;
    this.apply();
  },
};

// ---------------------------------------------------------------- sidebar

let tab = 'selection';

function h(html) { const d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstElementChild; }

function drawSidebar() {
  const body = document.getElementById('body');
  document.querySelectorAll('#tabs button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
  body.innerHTML = tab === 'board' ? boardPanel()
    : tab === 'history' ? historyPanel()
    : tab === 'library' ? libraryPanel()
    : selectionPanel();
  wireSidebar();
}

function boardPanel() {
  const b = Atlas.board;
  const count = b.cards.length;
  const cmps = b.cards.reduce((n, c) => n + c.components.length, 0);
  return `
  <div class="sec">
    <h3>Board</h3>
    <div class="field"><label>Name</label><div class="grow">
      <input class="num" style="width:100%" id="boardName" value="${esc(b.name)}"></div></div>
    <div class="muted">${count} card${count === 1 ? '' : 's'} · ${cmps} component${cmps === 1 ? '' : 's'}</div>
  </div>

  <div class="sec">
    <h3>Theme</h3>
    <div class="themes">
      ${THEMES.map(t => `<button class="theme ${b.theme === t.id ? 'on' : ''}" data-theme="${t.id}">
        <span class="chip" style="background:${t.chip}"><i style="background:${t.card};box-shadow:0 0 0 1px rgba(128,128,128,.35)"></i></span>
        <span>${t.name}</span></button>`).join('')}
    </div>
    <div class="muted" style="margin-top:9px">Every colour and size in Atlas comes from one token file. A theme is that file.</div>
  </div>

  <div class="sec">
    <h3>Layout</h3>
    <button class="b wide" data-act="tidy">Tidy board</button>
    <div class="muted" style="margin-top:8px">Pushes every card clear of its neighbours. Growth already pushes downward on its own; this cleans up after manual moves.</div>
  </div>

  <div class="sec">
    <h3>View</h3>
    <div class="field"><label>Zoom</label><div class="grow">
      <button class="b ico" data-act="zoomOut">−</button>
      <span class="b num" id="zoomLabel2">${Math.round(camera.z * 100)}%</span>
      <button class="b ico" data-act="zoomIn">+</button>
      <button class="b" data-act="fit">Fit</button>
    </div></div>
  </div>

  <div class="sec">
    <h3>New</h3>
    <button class="b wide primary" data-act="newCard">New card</button>
  </div>`;
}

function selectionPanel() {
  const c = Atlas.sc, k = Atlas.sk;
  if (!c) {
    return `<div class="sec"><h3>Nothing selected</h3>
      <div class="muted">Click a card to edit it. Click again inside it to select one component.
      Everything here is also reachable from the card itself.</div></div>
      <div class="sec"><button class="b wide primary" data-act="newCard">New card</button></div>`;
  }

  const fills = Object.keys(FILLS).map(f =>
    `<button class="sw ${c.chrome.fill === f ? 'on' : ''}" data-fill="${f}"
             style="background:var(${FILLS[f]})" title="${f}"></button>`).join('');

  const sizing = (axis) => {
    const s = c[axis];
    return `<div class="field"><label>${axis === 'width' ? 'Width' : 'Height'}</label><div class="grow">
      <div class="seg">
        <button class="b ${s.mode === 'hug' ? 'on' : ''}" data-size="${axis}:hug">Hug</button>
        <button class="b ${s.mode === 'fixed' ? 'on' : ''}" data-size="${axis}:fixed">Fixed</button>
      </div>
      ${s.mode === 'fixed'
        ? `<input class="num" data-sizeval="${axis}" value="${Math.round(s.value ?? (axis === 'width' ? c._w : c._h) ?? 0)}">`
        : `<span class="b num" style="background:none;color:var(--ink-3)">${Math.round((axis === 'width' ? c._w : c._h) || 0)}</span>`}
    </div></div>`;
  };

  const type = k && isTextKind(k.kind) ? `
  <div class="sec">
    <h3>Text · ${KINDS.find(x => x[0] === k.kind)?.[1] ?? k.kind}</h3>
    <div class="field"><label>Font</label><div class="grow"><div class="seg">
      ${[['sans', 'Sans'], ['serif', 'Serif'], ['mono', 'Mono']].map(([v, n]) =>
        `<button class="b ${k.family === v ? 'on' : ''}" data-type="family:${v}">${n}</button>`).join('')}
    </div></div></div>
    <div class="field"><label>Size</label><div class="grow">
      <button class="b ico" data-type="size:-1">−</button>
      <input class="num" data-typeval="size" value="${k.size}">
      <button class="b ico" data-type="size:+1">+</button>
    </div></div>
    <div class="field"><label>Weight</label><div class="grow"><div class="seg">
      ${[[400, 'Reg'], [560, 'Med'], [650, 'Semi'], [750, 'Bold']].map(([v, n]) =>
        `<button class="b ${k.weight === v ? 'on' : ''}" data-type="weight:${v}">${n}</button>`).join('')}
    </div></div></div>
    <div class="field"><label>Align</label><div class="grow"><div class="seg">
      ${[['left', '⌫'], ['center', '≡'], ['right', '⌦']].map(([v, n]) =>
        `<button class="b ${(k.align || 'left') === v ? 'on' : ''}" data-type="align:${v}" title="${v}">${n}</button>`).join('')}
    </div></div></div>
    <div class="field"><label>Tone</label><div class="grow"><div class="seg">
      ${[['ink', 'Ink'], ['soft', 'Soft'], ['accent', 'Accent']].map(([v, n]) =>
        `<button class="b ${(k.tone || 'ink') === v ? 'on' : ''}" data-type="tone:${v}">${n}</button>`).join('')}
    </div></div></div>
  </div>` : '';

  return `
  ${type}
  <div class="sec">
    <h3>Card</h3>
    <div class="field"><label>Chrome</label><div class="grow">
      <button class="b ${c.chrome.background ? 'on' : ''}" data-chrome="background" style="flex:1">Fill</button>
      <button class="b ${c.chrome.border ? 'on' : ''}" data-chrome="border" style="flex:1">Border</button>
    </div></div>
    ${c.chrome.background ? `<div class="field"><label>Colour</label><div class="grow swrow">${fills}</div></div>` : ''}
  </div>

  <div class="sec">
    <h3>Size</h3>
    ${sizing('width')}
    ${sizing('height')}
    <div class="muted">Each axis is independent. Hug means the card is exactly as big as its content.</div>
  </div>

  <div class="sec">
    <h3>Components</h3>
    <div class="clist">
      ${c.components.map((x, i) => `
        <div class="crow ${Atlas.sel.cmpId === x.id ? 'on' : ''}" data-pick="${x.id}">
          <span class="name">${esc(componentLabel(x))}</span>
          <span class="kind">${x.kind}</span>
          <button data-cmp="up:${x.id}" ${i === 0 ? 'style="visibility:hidden"' : ''}>↑</button>
          <button data-cmp="down:${x.id}" ${i === c.components.length - 1 ? 'style="visibility:hidden"' : ''}>↓</button>
          <button data-cmp="rm:${x.id}">✕</button>
        </div>`).join('') || '<div class="muted">Empty card.</div>'}
    </div>
    <div class="field" style="margin-top:9px"><div class="grow">
      <select class="b" style="flex:1" data-addsel>
        <option value="">Add component…</option>
        ${KINDS.map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}
      </select>
    </div></div>
  </div>

  <div class="sec">
    <h3>Card actions</h3>
    <div class="field"><div class="grow">
      <button class="b" style="flex:1" data-act="duplicate">Duplicate</button>
      <button class="b danger" style="flex:1" data-act="deleteCard">Delete</button>
    </div></div>
  </div>`;
}

function libraryPanel() {
  const boards = flatten(libraryTree?.entries || [])
    .filter(e => e.type === 'board')
    .sort((a, b) => b.modified - a.modified);
  const when = t => {
    const s = (Date.now() - t) / 1000;
    if (s < 90) return 'now';
    if (s < 3600) return Math.round(s / 60) + 'm';
    if (s < 86400) return Math.round(s / 3600) + 'h';
    return Math.round(s / 86400) + 'd';
  };
  return `
  <div class="sec">
    <h3>This board</h3>
    <div class="field"><label>Name</label><div class="grow">
      <input class="num" style="width:100%" id="boardName2" value="${esc(Atlas.board.name)}"></div></div>
    <div class="field"><div class="grow">
      <button class="b" style="flex:1" data-act="reveal">Show in Finder</button>
      <button class="b" style="flex:1" data-libact="dup">Duplicate</button>
    </div></div>
  </div>
  <div class="sec">
    <h3>Recent boards</h3>
    <div class="clist">
      ${boards.slice(0, 12).map(b => `
        <div class="crow ${b.path === Store.path ? 'on' : ''}" data-openboard="${esc(b.path)}">
          <span class="name">${esc(b.name)}</span>
          <span class="kind">${when(b.modified)}</span>
        </div>`).join('') || '<div class="muted">No other boards yet.</div>'}
    </div>
  </div>
  <div class="sec">
    <button class="b wide primary" data-act="library">Open library</button>
    <div class="field" style="margin-top:8px"><div class="grow">
      <button class="b" style="flex:1" data-act="newBoard">New board</button>
      <button class="b" style="flex:1" data-act="newFolder">New folder</button>
    </div></div>
  </div>`;
}

function componentLabel(k) {
  if (k.text) return k.text.slice(0, 40);
  if (k.items) return k.items[0]?.slice(0, 40) ?? 'List';
  if (k.title) return k.title.slice(0, 40);
  return KINDS.find(x => x[0] === k.kind)?.[1] ?? k.kind;
}

function historyPanel() {
  if (!Atlas.log.length) {
    return `<div class="sec"><h3>History</h3><div class="muted">No changes yet. Every edit lands
      here and you can step the board back to any point.</div></div>`;
  }
  const fmt = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const rows = Atlas.log.map((e, i) =>
    `<div class="hrow ${i === Atlas.log.length - 1 ? 'now' : ''}" data-revert="${i}">
       <span>${esc(e.label)}</span><span class="when">${fmt(e.time)}</span></div>`).reverse().join('');
  return `
  <div class="sec">
    <h3>History</h3>
    <div class="field"><div class="grow">
      <button class="b" style="flex:1" data-act="undo">Undo</button>
      <button class="b" style="flex:1" data-act="redo" ${Atlas.redoStack.length ? '' : 'disabled'}>Redo</button>
    </div></div>
    <div style="margin-top:6px">${rows}</div>
    <div class="muted" style="margin-top:9px">Click any point to step the board back to it.</div>
  </div>`;
}

// ---------------------------------------------------------------- sidebar wiring

function wireSidebar() {
  const body = document.getElementById('body');
  const c = () => Atlas.sc, k = () => Atlas.sk;

  body.querySelectorAll('[data-chrome]').forEach(b => b.onclick = () => {
    const key = b.dataset.chrome;
    Atlas.apply({ type: 'setChrome', cardId: c().id, patch: { [key]: !c().chrome[key] } });
  });
  body.querySelectorAll('[data-fill]').forEach(b => b.onclick = () =>
    Atlas.apply({ type: 'setChrome', cardId: c().id, patch: { fill: b.dataset.fill } }));

  body.querySelectorAll('[data-size]').forEach(b => b.onclick = () => {
    const [axis, mode] = b.dataset.size.split(':');
    const current = axis === 'width' ? (c()._w || DEFAULT_W) : (c()._h || 120);
    Atlas.apply({ type: 'resizeCard', cardId: c().id,
      [axis]: mode === 'hug' ? { mode: 'hug' } : { mode: 'fixed', value: Math.round(current) } });
  });
  body.querySelectorAll('[data-sizeval]').forEach(inp => inp.onchange = () => {
    const axis = inp.dataset.sizeval;
    const v = Math.max(axis === 'width' ? MIN_W : MIN_H, parseInt(inp.value, 10) || 0);
    Atlas.apply({ type: 'resizeCard', cardId: c().id, [axis]: { mode: 'fixed', value: v } });
  });

  body.querySelectorAll('[data-type]').forEach(b => b.onclick = () => {
    const [prop, raw] = b.dataset.type.split(':');
    let value = raw;
    if (prop === 'size') value = Math.max(9, Math.min(96, k().size + (raw === '+1' ? 1 : -1)));
    if (prop === 'weight') value = +raw;
    Atlas.apply({ type: 'patchComponent', cardId: c().id, cmpId: k().id, patch: { [prop]: value } });
  });
  body.querySelectorAll('[data-typeval]').forEach(inp => inp.onchange = () => {
    const v = Math.max(9, Math.min(96, parseInt(inp.value, 10) || k().size));
    Atlas.apply({ type: 'patchComponent', cardId: c().id, cmpId: k().id, patch: { size: v } });
  });

  body.querySelectorAll('[data-pick]').forEach(r => r.onclick = e => {
    if (e.target.closest('[data-cmp]')) return;
    Atlas.select(c().id, r.dataset.pick);
  });
  body.querySelectorAll('[data-cmp]').forEach(b => b.onclick = () => {
    const [act, id] = b.dataset.cmp.split(':');
    const list = c().components, i = list.findIndex(x => x.id === id);
    if (act === 'rm') Atlas.apply({ type: 'removeComponent', cardId: c().id, cmpId: id });
    else Atlas.apply({ type: 'moveComponent', cardId: c().id, cmpId: id, to: i + (act === 'up' ? -1 : 1) });
  });
  const addSel = body.querySelector('[data-addsel]');
  if (addSel) addSel.onchange = () => {
    if (!addSel.value) return;
    Atlas.apply({ type: 'addComponent', cardId: c().id, component: newComponent(addSel.value) });
  };

  body.querySelectorAll('[data-theme]').forEach(b => b.onclick = () =>
    Atlas.apply({ type: 'setTheme', theme: b.dataset.theme }));

  const name = body.querySelector('#boardName');
  if (name) name.onchange = () => Atlas.apply({ type: 'setBoard', patch: { name: name.value } });

  body.querySelectorAll('[data-openboard]').forEach(r => r.onclick = async () => {
    if (r.dataset.openboard !== Store.path) await openBoard(r.dataset.openboard);
  });
  body.querySelectorAll('[data-libact]').forEach(b => b.onclick = async () => {
    if (b.dataset.libact === 'dup') { await Store.duplicateBoard(Store.path); await refreshLibrary(); drawSidebar(); flash('Duplicated'); }
  });
  const name2 = body.querySelector('#boardName2');
  if (name2) name2.onchange = async () => {
    Atlas.apply({ type: 'setBoard', patch: { name: name2.value } });
    const r = await Store.renameBoard(Store.path, name2.value);
    Store.path = r.path; Store.name = r.name; Store.setTitle(r.name);
    settings.lastBoard = r.path; Store.writeSettings(settings);
    await refreshLibrary();
  };
  body.querySelectorAll('[data-revert]').forEach(r => r.onclick = () => Atlas.revertTo(+r.dataset.revert));
  body.querySelectorAll('[data-act]').forEach(b => b.onclick = () => MENU[b.dataset.act]?.());
}

// ---------------------------------------------------------------- commands

const MENU = {
  undo: () => Atlas.undo(),
  newBoard: () => newBoard(null),
  newFolder: async () => {
    const name = prompt('Folder name', 'New folder');
    if (!name) return;
    await Store.createFolder(null, name);
    await refreshLibrary();
    if (tab === 'library') drawSidebar();
    flash('Folder created');
  },
  library: () => showLibrary(),
  toggleSide: () => document.getElementById('side').classList.toggle('hidden'),
  reveal: () => Store.revealInFinder(Store.path),
  redo: () => Atlas.redo(),
  tidy,
  fit: () => camera.fit(),
  zoomIn: () => camera.zoomAt(innerWidth / 2, innerHeight / 2, 1.25),
  zoomOut: () => camera.zoomAt(innerWidth / 2, innerHeight / 2, 0.8),
  zoom100: () => camera.zoomAt(innerWidth / 2, innerHeight / 2, 1 / camera.z),
  newCard: () => {
    const at = camera.toBoard(innerWidth / 2 - 200, 160);
    Atlas.apply({ type: 'createCard', parentId: null,
      card: newCard({ x: Math.round(at.x), y: Math.round(at.y), components: [newComponent('text')] }) });
  },
  duplicate: () => {
    const c = Atlas.sc; if (!c) return;
    const copy = JSON.parse(JSON.stringify(c));
    const rename = x => { x.id = nid('c'); x.components.forEach(k => k.id = nid('k')); x.children.forEach(rename); };
    rename(copy); copy.x += 30; copy.y += 30;
    Atlas.apply({ type: 'createCard', parentId: null, card: copy });
  },
  deleteCard: () => { const c = Atlas.sc; if (c) Atlas.apply({ type: 'deleteCard', cardId: c.id }); },
  delete: () => {
    const c = Atlas.sc, k = Atlas.sk;
    if (k) Atlas.apply({ type: 'removeComponent', cardId: c.id, cmpId: k.id });
    else if (c) Atlas.apply({ type: 'deleteCard', cardId: c.id });
  },
};

// ---------------------------------------------------------------- editing

let dirty = null;

function commitEdit() {
  const ed = dirty; dirty = null;
  if (!ed || !ed.isConnected) return;
  const cardEl = ed.closest('[data-c]'), cmpEl = ed.closest('[data-k]');
  if (!cardEl || !cmpEl) return;
  const cardId = cardEl.dataset.c, cmpId = cmpEl.dataset.k;
  const k = Atlas.component(cardId, cmpId);
  if (!k) return;
  const text = ed.textContent, field = ed.dataset.edit;

  if (field.startsWith('items.')) {
    const i = +field.split('.')[1];
    if (k.items[i] === text) return;
    const items = [...k.items]; items[i] = text;
    Atlas.apply({ type: 'patchComponent', cardId, cmpId, patch: { items } }, { label: 'Edit text' });
  } else {
    if (k[field] === text) return;
    Atlas.apply({ type: 'patchComponent', cardId, cmpId, patch: { [field]: text } }, { label: 'Edit text' });
  }
}

// ---------------------------------------------------------------- interaction

function wire() {
  const stage = document.getElementById('stage');
  let mode = null, sx = 0, sy = 0, start = null, target = null;

  stage.addEventListener('pointerdown', e => {
    if (e.target.closest('#side, #status, #toggleSide')) return;
    if (!e.target.hasAttribute('contenteditable')) commitEdit();

    const rz = e.target.closest('[data-rz]');
    const cardEl = e.target.closest('[data-c]');
    sx = e.clientX; sy = e.clientY;

    if (rz && Atlas.sc) {
      target = Atlas.sc;
      start = { w: target._w, h: target._h };
      mode = 'rz-' + rz.dataset.rz;
      stage.setPointerCapture(e.pointerId);
      return;
    }

    if (e.target.closest('[data-add]')) {
      const kind = e.target.closest('[data-add]').dataset.add;
      Atlas.apply({ type: 'addComponent', cardId: cardEl.dataset.c, component: newComponent(kind) });
      return;
    }
    if (e.target.closest('[data-act]') && cardEl) return;

    const gripBtn = e.target.closest('.grip button');
    if (gripBtn && cardEl) {
      const cardId = cardEl.dataset.c, cmpId = e.target.closest('[data-k]').dataset.k;
      const list = Atlas.card(cardId).components, i = list.findIndex(x => x.id === cmpId);
      const act = gripBtn.dataset.act;
      if (act === 'rm') Atlas.apply({ type: 'removeComponent', cardId, cmpId });
      else Atlas.apply({ type: 'moveComponent', cardId, cmpId, to: i + (act === 'up' ? -1 : 1) });
      return;
    }

    if (cardEl) {
      const cardId = cardEl.dataset.c;
      const cmpEl = e.target.closest('[data-k]');
      const already = Atlas.sel.cardId === cardId;
      Atlas.select(cardId, already && cmpEl ? cmpEl.dataset.k : null);

      if (!e.target.hasAttribute('contenteditable') && !Atlas.find(cardId).parent) {
        target = Atlas.card(cardId);
        start = { x: target.x, y: target.y };
        mode = 'move';
        document.getElementById(cardId)?.classList.add('settling');
        stage.setPointerCapture(e.pointerId);
      }
      return;
    }

    Atlas.select(null, null);
    mode = 'pan'; start = { x: camera.x, y: camera.y };
    stage.classList.add('panning');
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener('pointermove', e => {
    if (!mode) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;

    if (mode === 'pan') { camera.x = start.x + dx; camera.y = start.y + dy; camera.apply(); return; }

    if (mode === 'move') {
      target.x = Math.round(start.x + dx / camera.z);
      target.y = Math.round(start.y + dy / camera.z);
      const el = document.getElementById(target.id);
      if (el) { el.style.left = target.x + 'px'; el.style.top = target.y + 'px'; }
      return;
    }

    if (mode.startsWith('rz')) {
      const dir = mode.slice(3);
      const el = document.getElementById(target.id);
      if (dir.includes('e')) {
        const w = Math.max(MIN_W, Math.round(start.w + dx / camera.z));
        target.width = { mode: 'fixed', value: w };
        el.style.width = w + 'px'; el.style.maxWidth = 'none';
      }
      if (dir.includes('s')) {
        const hh = Math.max(MIN_H, Math.round(start.h + dy / camera.z));
        target.height = { mode: 'fixed', value: hh };
        el.style.height = hh + 'px';
      }
      return;
    }
  });

  stage.addEventListener('pointerup', e => {
    stage.classList.remove('panning');
    document.querySelectorAll('.settling').forEach(el => el.classList.remove('settling'));

    if (mode === 'move' && target) {
      const to = { x: target.x, y: target.y };
      if (to.x !== start.x || to.y !== start.y) {
        target.x = start.x; target.y = start.y;
        // A drag is intent: place it exactly there and do not reflow around it.
        Atlas.apply({ type: 'moveCard', cardId: target.id, ...to }, { reflow: false });
      }
    }
    if (mode?.startsWith('rz') && target) {
      const w = { ...target.width }, hh = { ...target.height };
      target.width = { mode: 'fixed', value: start.w };
      target.height = { mode: 'hug' };
      Atlas.apply({ type: 'resizeCard', cardId: target.id, width: w, height: hh });
    }
    mode = null; target = null;
    try { stage.releasePointerCapture(e.pointerId); } catch {}
  });

  stage.addEventListener('wheel', e => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) camera.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
    else { camera.x -= e.deltaX; camera.y -= e.deltaY; camera.apply(); }
  }, { passive: false });

  document.addEventListener('input', e => {
    const ed = e.target.closest?.('[contenteditable]');
    if (ed) dirty = ed;
  });
  document.addEventListener('blur', () => commitEdit(), true);

  document.addEventListener('click', e => {
    const head = e.target.closest('[data-acc]');
    if (!head || e.target.hasAttribute('contenteditable')) return;
    const cardId = head.closest('[data-c]').dataset.c;
    const k = Atlas.component(cardId, head.dataset.acc);
    Atlas.apply({ type: 'patchComponent', cardId, cmpId: k.id, patch: { open: !k.open } }, { label: 'Toggle accordion' });
  });

  // Paste an image from the clipboard, or drop files onto the canvas.
  document.addEventListener('paste', async e => {
    const items = [...(e.clipboardData?.items || [])];
    const img = items.find(i => i.type.startsWith('image/'));
    if (!img) return;                       // plain text falls through to the editor
    e.preventDefault();
    const file = img.getAsFile();
    if (file) await insertImage(file);
  });

  stage.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  stage.addEventListener('drop', async e => {
    e.preventDefault();
    const at = camera.toBoard(e.clientX, e.clientY);
    for (const f of e.dataTransfer.files) {
      if (f.type.startsWith('image/')) await insertImage(f, at);
    }
  });

  addEventListener('keydown', e => {
    if (e.target.hasAttribute?.('contenteditable')) { if (e.key === 'Escape') e.target.blur(); return; }
    if (e.target.tagName === 'INPUT') return;
    const meta = e.metaKey || e.ctrlKey;
    if (meta && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? Atlas.redo() : Atlas.undo(); return; }
    if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); MENU.delete(); return; }
    if (e.key === 'Escape') Atlas.select(null, null);
  });

  document.getElementById('tabs').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    tab = b.dataset.tab; drawSidebar();
  };
  document.getElementById('toggleSide').onclick = () => {
    document.getElementById('side').classList.toggle('hidden');
  };
  document.querySelectorAll('#status [data-act]').forEach(b => b.onclick = () => MENU[b.dataset.act]?.());

  // resizable sidebar
  const grab = document.getElementById('grab'), side = document.getElementById('side');
  grab.addEventListener('pointerdown', e => {
    const startX = e.clientX, startW = side.offsetWidth;
    const move = ev => { side.style.width = Math.max(260, Math.min(560, startW - (ev.clientX - startX))) + 'px'; };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  });
}

/**
 * Import an image into the board package and place it. Dropped on empty canvas it
 * becomes its own card; with a card selected it joins that card.
 */
async function insertImage(file, at) {
  const base64 = await new Promise(res => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.readAsDataURL(file);
  });
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  const written = await Store.writeMedia(base64, ext);
  if (!written?.name) { flash('Could not import that image'); return; }

  const cmp = { ...newComponent('image'), media: written.name };
  if (Atlas.sc && !at) {
    Atlas.apply({ type: 'addComponent', cardId: Atlas.sc.id, component: cmp }, { label: 'Add image' });
  } else {
    const p = at || camera.toBoard(innerWidth / 2 - 190, 200);
    Atlas.apply({ type: 'createCard', parentId: null,
      card: newCard({ x: Math.round(p.x), y: Math.round(p.y), components: [cmp] }) }, { label: 'Add image' });
  }
  flash('Image added');
}

function flash(msg) {
  const el = document.getElementById('hint');
  el.textContent = msg; el.classList.add('on');
  clearTimeout(flash._t);
  flash._t = setTimeout(() => el.classList.remove('on'), 1800);
}

// ---------------------------------------------------------------- library screen
//
// The sidebar is for jumping between boards without leaving what you are doing.
// This is the other surface: everything at once, with search and management.

let libraryTree = null;

function flatten(entries, out = [], depth = 0, folder = null) {
  for (const e of entries) {
    if (e.type === 'folder') {
      out.push({ ...e, depth });
      flatten(e.children || [], out, depth + 1, e.path);
    } else {
      out.push({ ...e, depth, folder });
    }
  }
  return out;
}

async function refreshLibrary() {
  libraryTree = await Store.listLibrary();
  return libraryTree;
}

async function showLibrary() {
  await refreshLibrary();
  const el = document.getElementById('library');
  el.classList.add('on');
  drawLibrary();
  document.getElementById('libSearch')?.focus();
}

function hideLibrary() { document.getElementById('library').classList.remove('on'); }

function drawLibrary() {
  const q = (document.getElementById('libSearch')?.value || '').toLowerCase();
  const all = flatten(libraryTree?.entries || []);
  const boards = all.filter(e => e.type === 'board' && (!q || e.name.toLowerCase().includes(q)))
                    .sort((a, b) => b.modified - a.modified);
  const folders = all.filter(e => e.type === 'folder');

  const when = t => {
    const s = (Date.now() - t) / 1000;
    if (s < 90) return 'just now';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    return new Date(t).toLocaleDateString();
  };

  document.getElementById('libBody').innerHTML = `
    <div class="libgrid">
      ${boards.map(b => `
        <button class="libcard ${b.path === Store.path ? 'on' : ''}" data-open="${esc(b.path)}">
          <span class="thumb"></span>
          <span class="meta">
            <b>${esc(b.name)}</b>
            <i>${b.folder ? esc(b.folder.split('/').pop()) + ' · ' : ''}${b.cards} card${b.cards === 1 ? '' : 's'} · ${when(b.modified)}</i>
          </span>
          <span class="acts">
            <button data-lib="dup:${esc(b.path)}" title="Duplicate">⧉</button>
            <button data-lib="ren:${esc(b.path)}" title="Rename">✎</button>
            <button data-lib="del:${esc(b.path)}" title="Move to trash">✕</button>
          </span>
        </button>`).join('') || '<div class="muted">No boards yet.</div>'}
    </div>
    ${folders.length ? `<div class="sec" style="margin-top:26px"><h3>Folders</h3>
      <div class="libfolders">${folders.map(f =>
        `<button class="b" data-newin="${esc(f.path)}">+ Board in ${esc(f.name)}</button>`).join('')}</div></div>` : ''}
  `;

  const body = document.getElementById('libBody');
  body.querySelectorAll('[data-open]').forEach(b => b.onclick = async e => {
    if (e.target.closest('[data-lib]')) return;
    hideLibrary();
    await openBoard(b.dataset.open);
  });
  body.querySelectorAll('[data-lib]').forEach(b => b.onclick = async e => {
    e.stopPropagation();
    const [act, path] = b.dataset.lib.split(/:(.+)/);
    if (act === 'dup') { await Store.duplicateBoard(path); }
    if (act === 'del') {
      if (!confirm('Move this board to the Atlas trash? It stays recoverable in .atlas/trash.')) return;
      await Store.trashBoard(path);
      if (path === Store.path) { Store.path = null; }
    }
    if (act === 'ren') {
      const name = prompt('Rename board', path.split('/').pop().replace(/\.atlas$/, ''));
      if (!name) return;
      const r = await Store.renameBoard(path, name);
      if (path === Store.path) { Store.path = r.path; Store.setTitle(r.name); }
    }
    await refreshLibrary(); drawLibrary();
  });
  body.querySelectorAll('[data-newin]').forEach(b => b.onclick = async () => {
    hideLibrary(); await newBoard(b.dataset.newin);
  });
}

// ---------------------------------------------------------------- boot

let settings = {};

async function boot() {
  Atlas.on(() => render());
  wire();
  camera.apply();

  settings = await Store.readSettings();

  const lib = await refreshLibrary();
  const boards = flatten(lib?.entries || []).filter(e => e.type === 'board');
  const last = settings.lastBoard && boards.find(b => b.path === settings.lastBoard);

  if (last) {
    await openBoard(last.path);
  } else if (boards.length) {
    await openBoard(boards.sort((a, b) => b.modified - a.modified)[0].path);
  } else {
    await newBoard(null);
  }

  document.getElementById('libSearch').addEventListener('input', drawLibrary);
  document.getElementById('libClose').onclick = hideLibrary;
  document.getElementById('libNew').onclick = async () => { hideLibrary(); await newBoard(null); };
  document.getElementById('libFolder').onclick = async () => {
    const name = prompt('Folder name', 'New folder');
    if (!name) return;
    await Store.createFolder(null, name);
    await refreshLibrary(); drawLibrary();
  };
  document.getElementById('library').addEventListener('pointerdown', e => {
    if (e.target.id === 'library') hideLibrary();
  });
}

window.Atlas = Atlas;
boot();

/* Atlas demo core.
 *
 * Shared by all three control demos. The point of the exercise is that the model,
 * the operations and the CONTROL REGISTRY are identical across them, and only the
 * surface that renders the registry differs. That is the architecture being
 * tested, not just a look.
 *
 * Everything here is deliberately small enough to read in one sitting.
 */

// ---------------------------------------------------------------- model
//
// Everything on the canvas is a card. A card is chrome plus an ordered list of
// components, plus optionally other cards. There are no card types.

let uid = 0;
const id = (p) => p + (++uid);

function card(o) {
  return {
    id: id('c'),
    x: 0, y: 0,
    width: { mode: 'fixed', value: 380 },   // hug or fixed
    height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [],
    children: [],
    ...o,
  };
}
function cmp(kind, o) { return { id: id('k'), kind, ...o }; }

const FILLS = {
  white:  { css: 'var(--fill-white)',  dark: false },
  paper:  { css: 'var(--fill-paper)',  dark: false },
  butter: { css: 'var(--fill-butter)', dark: false },
  sky:    { css: 'var(--fill-sky)',    dark: false },
  sage:   { css: 'var(--fill-sage)',   dark: false },
  ink:    { css: 'var(--fill-ink)',    dark: true  },
};

const COMPONENT_KINDS = [
  ['headline',  'Headline'],
  ['text',      'Text'],
  ['bullets',   'Bullet list'],
  ['quote',     'Quote'],
  ['code',      'Code'],
  ['image',     'Image'],
  ['link',      'Link preview'],
  ['accordion', 'Accordion'],
  ['divider',   'Divider'],
];

// A small realistic board. Same content in every demo so they compare fairly.
function demoBoard() {
  uid = 0;
  return {
    cards: [
      card({
        x: 40, y: 40,
        width: { mode: 'hug' },
        chrome: { background: false, border: false, fill: 'white' },
        components: [cmp('title', { text: 'How retrieval actually works' })],
      }),
      card({
        x: 40, y: 150, width: { mode: 'fixed', value: 430 },
        components: [
          cmp('headline', { text: 'One card, many parts' }),
          cmp('text', { text: 'A card is a container of components. Whether it shows a background or a border is just a property of the card, not a different kind of thing.' }),
          cmp('bullets', { items: ['Headlines and text', 'Bullet lists like this one', 'Images, code and links'] }),
        ],
      }),
      card({
        x: 40, y: 470, width: { mode: 'fixed', value: 430 },
        chrome: { background: true, border: false, fill: 'butter' },
        components: [
          cmp('text', { text: 'This is the step everyone skips.' }),
          cmp('accordion', { text: 'Why it matters', body: 'Rewriting the question into several queries is what separates a demo from something that works on real documents.', open: false }),
        ],
      }),
      card({
        x: 530, y: 150, width: { mode: 'fixed', value: 400 },
        components: [
          cmp('image', {}),
          cmp('text', { text: 'Screenshots and images drop straight in.' }),
        ],
      }),
      card({
        x: 530, y: 500, width: { mode: 'fixed', value: 400 },
        chrome: { background: true, border: false, fill: 'ink' },
        components: [cmp('headline', { text: 'If you cannot cite it, you cannot claim it.' })],
      }),
      // A frame: a card that contains cards. Same object, same controls.
      card({
        x: 990, y: 150, width: { mode: 'fixed', value: 420 },
        chrome: { background: true, border: true, fill: 'paper' },
        components: [cmp('headline', { text: 'Grouped work' })],
        children: [
          card({ x: 0, y: 0, width: { mode: 'fixed', value: 372 },
                 chrome: { background: true, border: true, fill: 'sky' },
                 components: [cmp('text', { text: 'A frame is a card with cards inside it.' })] }),
          card({ x: 0, y: 0, width: { mode: 'fixed', value: 372 },
                 chrome: { background: true, border: true, fill: 'sage' },
                 components: [cmp('text', { text: 'Nothing new to learn, nothing new to break.' })] }),
        ],
      }),
    ],
  };
}

// ---------------------------------------------------------------- operations
//
// The only way to change a board. Controls emit these; an agent would emit the
// same ones. Every op returns its inverse, so undo needs no snapshots.

const Atlas = {
  board: demoBoard(),
  sel: { cardId: null, cmpId: null },
  undoStack: [],
  redoStack: [],
  listeners: [],

  on(fn) { this.listeners.push(fn); },
  emit(what) { for (const f of this.listeners) f(what); },

  find(cardId, list = this.board.cards, parent = null) {
    for (const c of list) {
      if (c.id === cardId) return { card: c, parent, list };
      const hit = this.find(cardId, c.children, c);
      if (hit) return hit;
    }
    return null;
  },

  component(cardId, cmpId) {
    const f = this.find(cardId);
    return f ? f.card.components.find(k => k.id === cmpId) : null;
  },

  get selectedCard() { return this.sel.cardId ? this.find(this.sel.cardId)?.card : null; },
  get selectedCmp() { return this.sel.cmpId ? this.component(this.sel.cardId, this.sel.cmpId) : null; },

  select(cardId, cmpId = null) {
    if (this.sel.cardId === cardId && this.sel.cmpId === cmpId) return;
    this.sel = { cardId, cmpId };
    this.emit('selection');
  },

  // apply returns the inverse op
  apply(op, record = true) {
    const inv = OPS[op.type](this, op);
    if (record) {
      this.undoStack.push(inv);
      if (this.undoStack.length > 200) this.undoStack.shift();
      this.redoStack.length = 0;
    }
    this.emit('model');
    return inv;
  },

  undo() {
    const op = this.undoStack.pop();
    if (!op) return false;
    this.redoStack.push(this.apply(op, false));
    this.emit('model');
    return true;
  },

  redo() {
    const op = this.redoStack.pop();
    if (!op) return false;
    this.undoStack.push(this.apply(op, false));
    this.emit('model');
    return true;
  },
};

const OPS = {
  setChrome(A, op) {
    const c = A.find(op.cardId).card;
    const before = { ...c.chrome };
    Object.assign(c.chrome, op.patch);
    return { type: 'setChrome', cardId: op.cardId, patch: before };
  },

  moveCard(A, op) {
    const c = A.find(op.cardId).card;
    const before = { x: c.x, y: c.y };
    c.x = op.x; c.y = op.y;
    return { type: 'moveCard', cardId: op.cardId, ...before };
  },

  resizeCard(A, op) {
    const c = A.find(op.cardId).card;
    const before = { width: { ...c.width }, height: { ...c.height } };
    if (op.width) c.width = op.width;
    if (op.height) c.height = op.height;
    return { type: 'resizeCard', cardId: op.cardId, ...before };
  },

  addComponent(A, op) {
    const c = A.find(op.cardId).card;
    const at = op.index ?? c.components.length;
    c.components.splice(at, 0, op.component);
    return { type: 'removeComponent', cardId: op.cardId, cmpId: op.component.id };
  },

  removeComponent(A, op) {
    const c = A.find(op.cardId).card;
    const i = c.components.findIndex(k => k.id === op.cmpId);
    if (i < 0) return { type: 'noop' };
    const [gone] = c.components.splice(i, 1);
    if (A.sel.cmpId === op.cmpId) A.sel.cmpId = null;
    return { type: 'addComponent', cardId: op.cardId, index: i, component: gone };
  },

  moveComponent(A, op) {
    const c = A.find(op.cardId).card;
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
    (op.parentId ? A.find(op.parentId).card.children : A.board.cards).push(op.card);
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

  noop() { return { type: 'noop' }; },
};

// ---------------------------------------------------------------- control registry
//
// THE architectural point. Controls are data. A new control is a new entry here
// and cannot break an existing one, because it does not touch its code. Every
// control produces ops, the same ops an agent produces, so nothing the UI can do
// is outside what the agent can do.
//
//   surfaces  where this control is allowed to appear
//   when      whether it applies to the current selection
//   value     current value, derived from the model every render
//   apply     the ops to emit

const CONTROLS = [
  {
    id: 'chrome.background', group: 'Card', label: 'Fill', kind: 'toggle',
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.card,
    value: s => s.card.chrome.background,
    apply: (s, v) => [{ type: 'setChrome', cardId: s.card.id, patch: { background: v } }],
  },
  {
    id: 'chrome.border', group: 'Card', label: 'Border', kind: 'toggle',
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.card,
    value: s => s.card.chrome.border,
    apply: (s, v) => [{ type: 'setChrome', cardId: s.card.id, patch: { border: v } }],
  },
  {
    id: 'chrome.fill', group: 'Card', label: 'Colour', kind: 'swatches',
    surfaces: ['inspector', 'card', 'dock'],
    when: s => !!s.card && s.card.chrome.background,
    options: () => Object.keys(FILLS),
    value: s => s.card.chrome.fill,
    apply: (s, v) => [{ type: 'setChrome', cardId: s.card.id, patch: { fill: v } }],
  },
  {
    id: 'size.width', group: 'Card', label: 'Width', kind: 'segmented',
    surfaces: ['inspector', 'dock', 'palette'],
    when: s => !!s.card,
    options: () => [['hug', 'Hug content'], ['fixed', 'Fixed']],
    value: s => s.card.width.mode,
    apply: (s, v) => [{
      type: 'resizeCard', cardId: s.card.id,
      width: v === 'hug' ? { mode: 'hug' } : { mode: 'fixed', value: s.card._measuredWidth || 380 },
    }],
  },
  {
    id: 'size.fit', group: 'Card', label: 'Fit height to content', kind: 'button',
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.card && s.card.height.mode === 'fixed',
    apply: s => [{ type: 'resizeCard', cardId: s.card.id, height: { mode: 'hug' } }],
  },
  {
    id: 'component.add', group: 'Components', label: 'Add component', kind: 'menu',
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.card,
    options: () => COMPONENT_KINDS,
    apply: (s, kind) => [{
      type: 'addComponent', cardId: s.card.id,
      index: s.cmp ? s.card.components.findIndex(k => k.id === s.cmp.id) + 1 : undefined,
      component: newComponent(kind),
    }],
  },
  {
    id: 'component.up', group: 'Components', label: 'Move up', kind: 'button', icon: '↑',
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.cmp && s.card.components.indexOf(s.cmp) > 0,
    apply: s => [{
      type: 'moveComponent', cardId: s.card.id, cmpId: s.cmp.id,
      to: s.card.components.indexOf(s.cmp) - 1,
    }],
  },
  {
    id: 'component.down', group: 'Components', label: 'Move down', kind: 'button', icon: '↓',
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.cmp && s.card.components.indexOf(s.cmp) < s.card.components.length - 1,
    apply: s => [{
      type: 'moveComponent', cardId: s.card.id, cmpId: s.cmp.id,
      to: s.card.components.indexOf(s.cmp) + 1,
    }],
  },
  {
    id: 'component.remove', group: 'Components', label: 'Remove component', kind: 'button', icon: '✕',
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.cmp,
    apply: s => [{ type: 'removeComponent', cardId: s.card.id, cmpId: s.cmp.id }],
  },
  {
    id: 'card.duplicate', group: 'Card', label: 'Duplicate card', kind: 'button',
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.card,
    apply: s => {
      const copy = JSON.parse(JSON.stringify(s.card));
      const rename = (c) => {
        c.id = id('c'); c.x += 28; c.y += 28;
        c.components.forEach(k => k.id = id('k'));
        c.children.forEach(rename);
      };
      rename(copy);
      return [{ type: 'createCard', parentId: null, card: copy }];
    },
  },
  {
    id: 'card.delete', group: 'Card', label: 'Delete card', kind: 'button', danger: true,
    surfaces: ['inspector', 'card', 'dock', 'palette'],
    when: s => !!s.card,
    apply: s => [{ type: 'deleteCard', cardId: s.card.id }],
  },
  {
    id: 'card.new', group: 'Board', label: 'New card', kind: 'button',
    surfaces: ['dock', 'palette'],
    when: () => true,
    apply: () => [{
      type: 'createCard', parentId: null,
      card: card({ x: 60 + Math.round(Math.random() * 120), y: 820,
                   components: [cmp('text', { text: 'New card' })] }),
    }],
  },
];

function newComponent(kind) {
  switch (kind) {
    case 'headline':  return cmp('headline', { text: 'Headline' });
    case 'text':      return cmp('text', { text: 'Write something.' });
    case 'bullets':   return cmp('bullets', { items: ['First point', 'Second point'] });
    case 'quote':     return cmp('quote', { text: 'A line worth setting apart.' });
    case 'code':      return cmp('code', { text: 'atlas.apply(op)' });
    case 'image':     return cmp('image', {});
    case 'link':      return cmp('link', { title: 'A page worth showing', host: 'example.com' });
    case 'accordion': return cmp('accordion', { text: 'Reveal on cue', body: 'Beats can open this, and so can a click.', open: false });
    case 'divider':   return cmp('divider', {});
    default:          return cmp('text', { text: '' });
  }
}

// What a surface asks for: the controls that apply right now.
function controlsFor(surface) {
  const s = { card: Atlas.selectedCard, cmp: Atlas.selectedCmp };
  return CONTROLS.filter(c => c.surfaces.includes(surface) && c.when(s))
                 .map(c => ({ ...c, _v: c.value ? c.value(s) : undefined }));
}

// An in-progress text edit is committed before any control runs, so a control
// never discards what was just typed and never fights the caret.
let dirtyEditable = null;

function commitEdit() {
  const ed = dirtyEditable;
  dirtyEditable = null;
  if (!ed || !ed.isConnected) return;

  const cardEl = ed.closest('[data-c]'), cmpEl = ed.closest('[data-k]');
  if (!cardEl || !cmpEl) return;
  const cardId = cardEl.dataset.c, cmpId = cmpEl.dataset.k;
  const k = Atlas.component(cardId, cmpId);
  if (!k) return;

  const text = ed.textContent;
  const field = ed.dataset.edit;

  if (field.startsWith('items.')) {
    const i = +field.split('.')[1];
    if (k.items[i] === text) return;
    const items = [...k.items]; items[i] = text;
    Atlas.apply({ type: 'patchComponent', cardId, cmpId, patch: { items } });
  } else {
    if (k[field] === text) return;                 // nothing changed, no operation
    Atlas.apply({ type: 'patchComponent', cardId, cmpId, patch: { [field]: text } });
  }
}

function runControl(ctrl, v) {
  commitEdit();
  const s = { card: Atlas.selectedCard, cmp: Atlas.selectedCmp };
  for (const op of ctrl.apply(s, v)) Atlas.apply(op);
}

// ---------------------------------------------------------------- rendering

const esc = (t) => String(t ?? '').replace(/[&<>]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[m]));

function componentHTML(k) {
  switch (k.kind) {
    case 'title':
    case 'headline':
      return `<div class="cmp ${k.kind}" data-k="${k.id}"><span contenteditable data-edit="text">${esc(k.text)}</span></div>`;
    case 'text':
      return `<div class="cmp text" data-k="${k.id}"><span contenteditable data-edit="text">${esc(k.text)}</span></div>`;
    case 'quote':
      return `<div class="cmp quote" data-k="${k.id}"><span contenteditable data-edit="text">${esc(k.text)}</span></div>`;
    case 'code':
      return `<div class="cmp code" data-k="${k.id}"><span contenteditable data-edit="text">${esc(k.text)}</span></div>`;
    case 'bullets':
      return `<div class="cmp bullets" data-k="${k.id}"><ul>${
        k.items.map((it, i) => `<li><span contenteditable data-edit="items.${i}">${esc(it)}</span></li>`).join('')
      }</ul></div>`;
    case 'image':
      return `<div class="cmp image" data-k="${k.id}"><div class="ph"></div></div>`;
    case 'divider':
      return `<div class="cmp divider" data-k="${k.id}"></div>`;
    case 'link':
      return `<div class="cmp link" data-k="${k.id}"><div class="fav"></div><div><b>${esc(k.title)}</b><span>${esc(k.host)}</span></div></div>`;
    case 'accordion':
      return `<div class="cmp accordion ${k.open ? 'open' : ''}" data-k="${k.id}">
        <div class="head" data-acc="${k.id}"><span class="chev">▶</span><span contenteditable data-edit="text">${esc(k.text)}</span></div>
        <div class="body"><div><p>${esc(k.body)}</p></div></div>
      </div>`;
    default:
      return '';
  }
}

function cardHTML(c) {
  const fill = FILLS[c.chrome.fill] || FILLS.white;
  const cls = [
    'card',
    c.chrome.background ? 'bg' : '',
    c.chrome.border ? 'bd' : '',
    fill.dark ? 'dark' : '',
    c.children.length ? 'frame' : '',
    Atlas.sel.cardId === c.id ? 'sel' : '',
    c.height.mode === 'fixed' ? 'clipped' : '',
  ].filter(Boolean).join(' ');

  const style = [
    `left:${c.x}px`, `top:${c.y}px`,
    `--card-fill:${fill.css}`,
    c.width.mode === 'fixed' ? `width:${c.width.value}px` : 'width:max-content;max-width:820px',
    c.height.mode === 'fixed' ? `height:${c.height.value}px` : '',
  ].filter(Boolean).join(';');

  const kids = c.children.length
    ? `<div class="kids">${c.children.map(k => `
        <div class="card ${k.chrome.background ? 'bg' : ''} ${k.chrome.border ? 'bd' : ''} ${Atlas.sel.cardId === k.id ? 'sel' : ''}"
             data-c="${k.id}"
             style="position:relative;left:0;top:0;margin-top:var(--s-3);--card-fill:${(FILLS[k.chrome.fill] || FILLS.white).css};width:100%">
          ${k.components.map(componentHTML).join('')}
        </div>`).join('')}</div>`
    : '';

  return `<div class="${cls}" data-c="${c.id}" style="${style}">
    ${c.components.map(componentHTML).join('')}${kids}
  </div>`;
}

function render() {
  const vp = document.getElementById('viewport');
  vp.innerHTML = Atlas.board.cards.map(cardHTML).join('');

  // Record measured widths so switching Fixed -> Hug -> Fixed keeps its size.
  for (const c of Atlas.board.cards) {
    const el = vp.querySelector(`[data-c="${c.id}"]`);
    if (el) c._measuredWidth = Math.round(el.getBoundingClientRect().width / camera.z);
  }
  markSelectedComponent();
}

function markSelectedComponent() {
  document.querySelectorAll('.cmp.selcmp').forEach(e => e.classList.remove('selcmp'));
  if (!Atlas.sel.cmpId) return;
  const el = document.querySelector(`[data-c="${Atlas.sel.cardId}"] [data-k="${Atlas.sel.cmpId}"]`);
  if (el) el.classList.add('selcmp');
}

// ---------------------------------------------------------------- camera

const camera = {
  x: 0, y: 0, z: 1,
  apply() {
    const vp = document.getElementById('viewport');
    vp.style.transform = `translate(${this.x}px,${this.y}px) scale(${this.z})`;
    document.getElementById('dots').style.backgroundPosition = `${this.x % 26}px ${this.y % 26}px`;
    const zl = document.getElementById('zoomLabel');
    if (zl) zl.textContent = Math.round(this.z * 100) + '%';
  },
  toBoard(sx, sy) { return { x: (sx - this.x) / this.z, y: (sy - this.y) / this.z }; },
  zoomAt(sx, sy, factor) {
    const nz = Math.min(Math.max(this.z * factor, 0.15), 3);
    if (nz === this.z) return;
    const b = this.toBoard(sx, sy);
    this.z = nz;
    this.x = sx - b.x * nz; this.y = sy - b.y * nz;
    this.apply();
  },
};

// ---------------------------------------------------------------- interaction

function wireCanvas({ onSelect } = {}) {
  const stage = document.getElementById('stage');
  let mode = null, sx = 0, sy = 0, start = null, target = null;

  stage.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.chrome-ui')) return;
    // Clicking away from a card commits whatever was being typed, before the
    // selection changes underneath it.
    if (!e.target.hasAttribute('contenteditable')) commitEdit();

    const resize = e.target.closest('[data-resize]');
    const cardEl = e.target.closest('[data-c]');
    sx = e.clientX; sy = e.clientY;

    if (resize) {
      target = Atlas.find(resize.dataset.resize).card;
      start = { w: target._measuredWidth, h: target.height.value };
      mode = 'resize-' + resize.dataset.dir;
      stage.setPointerCapture(e.pointerId);
      return;
    }

    if (cardEl) {
      const cardId = cardEl.dataset.c;
      const cmpEl = e.target.closest('[data-k]');
      // Clicking a card selects the card. Clicking again inside it selects the
      // component you pointed at, so one object is never two clicks away.
      const already = Atlas.sel.cardId === cardId;
      Atlas.select(cardId, already && cmpEl ? cmpEl.dataset.k : null);
      onSelect?.();

      if (!e.target.hasAttribute('contenteditable')) {
        target = Atlas.find(cardId).card;
        if (target && !Atlas.find(cardId).parent) {
          start = { x: target.x, y: target.y };
          mode = 'move';
          stage.setPointerCapture(e.pointerId);
        }
      }
      return;
    }

    Atlas.select(null, null);
    onSelect?.();
    mode = 'pan';
    start = { x: camera.x, y: camera.y };
    stage.setPointerCapture(e.pointerId);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!mode) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;

    if (mode === 'pan') {
      camera.x = start.x + dx; camera.y = start.y + dy;
      camera.apply();
      return;
    }
    if (mode === 'move') {
      target.x = Math.round(start.x + dx / camera.z);
      target.y = Math.round(start.y + dy / camera.z);
      const el = document.querySelector(`[data-c="${target.id}"]`);
      if (el) { el.style.left = target.x + 'px'; el.style.top = target.y + 'px'; }
      return;
    }
    if (mode.startsWith('resize')) {
      const w = Math.max(160, Math.round(start.w + dx / camera.z));
      target.width = { mode: 'fixed', value: w };
      const el = document.querySelector(`[data-c="${target.id}"]`);
      if (el) { el.style.width = w + 'px'; el.style.maxWidth = 'none'; }
      if (mode === 'resize-se') {
        const h = Math.max(70, Math.round((start.h || el.offsetHeight) + dy / camera.z));
        target.height = { mode: 'fixed', value: h };
        el.style.height = h + 'px';
        el.classList.add('clipped');
      }
      return;
    }
  });

  stage.addEventListener('pointerup', (e) => {
    // A click that changed nothing must not produce an operation. v1 pushed an
    // undo snapshot on every mousedown, so the stack filled with no-ops and Cmd-Z
    // looked broken. Compare against the start state before recording anything.
    if (mode === 'move' && target) {
      const to = { x: target.x, y: target.y };
      if (to.x !== start.x || to.y !== start.y) {
        target.x = start.x; target.y = start.y;          // one drag, one undo step
        Atlas.apply({ type: 'moveCard', cardId: target.id, ...to });
      }
    }
    if (mode && mode.startsWith('resize') && target) {
      const w = target.width, h = target.height;
      const changed = w.value !== start.w || (h.mode === 'fixed') !== !!start.h || h.value !== start.h;
      if (changed) {
        target.width = { mode: 'fixed', value: start.w };
        target.height = start.h ? { mode: 'fixed', value: start.h } : { mode: 'hug' };
        Atlas.apply({ type: 'resizeCard', cardId: target.id, width: w, height: h });
      }
    }
    mode = null; target = null;
    stage.releasePointerCapture?.(e.pointerId);
  });

  stage.addEventListener('wheel', (e) => {
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) camera.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01));
    else { camera.x -= e.deltaX; camera.y -= e.deltaY; camera.apply(); }
  }, { passive: false });

  // Typing writes through ops, so it is undoable like anything else.
  //
  // The pre-edit value is read from the MODEL, never captured from a focus event.
  // Focus events do not fire when the window is not frontmost, which silently
  // broke this the first time and is exactly the sort of thing that only shows up
  // when someone is recording. Nothing here depends on focusin at all.
  document.addEventListener('input', (e) => {
    const ed = e.target.closest?.('[contenteditable]');
    if (ed) dirtyEditable = ed;
  });
  document.addEventListener('blur', () => commitEdit(), true);

  // accordions are genuinely interactive, click to open
  document.addEventListener('click', (e) => {
    const head = e.target.closest('[data-acc]');
    if (!head || e.target.hasAttribute('contenteditable')) return;
    const cardId = head.closest('[data-c]').dataset.c;
    const k = Atlas.component(cardId, head.dataset.acc);
    Atlas.apply({ type: 'patchComponent', cardId, cmpId: k.id, patch: { open: !k.open } });
  });

  addEventListener('keydown', (e) => {
    if (e.target.hasAttribute?.('contenteditable')) {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    const meta = e.metaKey || e.ctrlKey;
    if (meta && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      e.shiftKey ? Atlas.redo() : Atlas.undo();
      return;
    }
    if (e.key === 'Backspace' && Atlas.sel.cardId) {
      e.preventDefault();
      const s = { card: Atlas.selectedCard, cmp: Atlas.selectedCmp };
      if (s.cmp) Atlas.apply({ type: 'removeComponent', cardId: s.card.id, cmpId: s.cmp.id });
      else Atlas.apply({ type: 'deleteCard', cardId: s.card.id });
    }
    if (e.key === 'Escape') { Atlas.select(null, null); onSelect?.(); }
  });
}

function flash(msg) {
  let h = document.querySelector('.hint');
  if (!h) { h = document.createElement('div'); h.className = 'hint chrome-ui'; document.body.appendChild(h); }
  h.textContent = msg;
  h.classList.add('show');
  clearTimeout(flash._t);
  flash._t = setTimeout(() => h.classList.remove('show'), 2200);
}

function switcher(active) {
  const nav = document.createElement('div');
  nav.className = 'panel chrome-ui';
  nav.id = 'which';
  nav.innerHTML = [
    ['a-inspector.html', 'A · Inspector'],
    ['b-inplace.html', 'B · In place'],
    ['c-dock.html', 'C · Dock'],
  ].map(([href, label]) =>
    `<a href="${href}" class="${href.startsWith(active) ? 'on' : ''}">${label}</a>`).join('');
  document.body.appendChild(nav);
}

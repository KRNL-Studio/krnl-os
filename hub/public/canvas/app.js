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

/* View only is the page's own flag (setReadonly). It is set here before anything reads it, so the name is
   always this flag and never an element of the page. */
window.READONLY = false;
const MIN_ZOOM = 0.15, MAX_ZOOM = 4;   // how far a person zooms; Fit may go below the floor
const FAR_ZOOM = 0.2;   // below this, body text is 3px tall: cards are drawn as their boxes (KOB-83)
const MIN_W = 180, MIN_H = 60;
const GAP = 26;                 // breathing room reflow preserves between cards

/* Six note colours, named as they were stored. `ink` is from before there were six and shows grey. */
const FILLS = {
  white: '--note-white', butter: '--note-yellow', sage: '--note-green',
  sky: '--note-blue', blush: '--note-pink', paper: '--note-grey', ink: '--note-grey',
};
/** A card's colour token: one of FILLS's own names, or white. Never a name every object has (constructor). */
const fillVar = fill => (typeof fill === 'string' && Object.hasOwn(FILLS, fill) ? FILLS[fill] : FILLS.white);
const NOTE_COLOURS = [['white', 'White'], ['butter', 'Yellow'], ['sage', 'Green'], ['sky', 'Blue'], ['blush', 'Pink'], ['paper', 'Grey']];

/* Shapes for diagrams (KOB-104). A shape is a card drawn as its outline, with its words in the middle, so it
   resizes, takes a colour and connects like any card. A card without one is the usual box. */
const SHAPES = [['rectangle', 'Rectangle'], ['ellipse', 'Ellipse'], ['diamond', 'Diamond']];
const SHAPE_SIZE = { rectangle: [200, 110], ellipse: [200, 120], diamond: [220, 150] };
const shapeOf = c => (SHAPES.some(([s]) => s === c.chrome.shape) ? c.chrome.shape : null);
const SHAPE_ICONS = {
  card: '<rect x="4" y="5" width="16" height="14" rx="2"/><path d="M8 10h8M8 14h5"/>',
  rectangle: '<rect x="3" y="6" width="18" height="12" rx="1"/>',
  ellipse: '<ellipse cx="12" cy="12" rx="9" ry="6.5"/>',
  diamond: '<path d="M12 3 21 12 12 21 3 12Z"/>',
};

/* Text comes in three sizes, and that is the only choice about type. What a board
   carries from before (a theme, a font, a weight, a number for a size, a tone, an
   alignment) stays in it as it was and no longer changes how anything looks. */
const TEXT_SIZES = [['s', 'S', 'Small'], ['m', 'M', 'Medium'], ['l', 'L', 'Large']];
const textSize = k => (k.textSize === 's' || k.textSize === 'l' ? k.textSize : 'm');

const KINDS = [
  ['title',     'Title'],
  ['headline',  'Headline'],
  ['board',     'Link to a canvas'],
  ['widget',    'HTML widget'],
  ['text',      'Text'],
  ['bullets',   'Bullet list'],
  ['checklist', 'Checklist'],
  ['toggle',    'Toggle'],
  ['quote',     'Quote'],
  ['code',      'Code'],
  ['image',     'Image'],
  ['link',      'Link'],
  ['accordion', 'Accordion'],
  ['divider',   'Divider'],
];

const TEXT_KINDS = new Set(['title', 'headline', 'text', 'bullets', 'checklist', 'quote', 'code', 'accordion', 'toggle']);
const isTextKind = k => TEXT_KINDS.has(k);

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
  // No styling baked in: a new part is medium-sized text.
  const base = { id: nid('k'), kind };
  switch (kind) {
    case 'title':     return { ...base, text: 'Title' };
    case 'headline':  return { ...base, text: 'Headline' };
    case 'text':      return { ...base, text: 'Write something.' };
    case 'bullets':   return { ...base, items: ['First point', 'Second point'] };
    case 'checklist': return { ...base, items: ['First thing', 'Second thing'], done: [false, false] };
    // A toggle you have just made should be a toggle with somewhere to write in
    // it, not a toggle that has decided you wanted a bullet list.
    case 'toggle':    return { ...base, text: 'Toggle', open: true, children: [newComponent('text')] };
    case 'quote':     return { ...base, text: 'A line worth setting apart.' };
    case 'code':      return { ...base, text: 'code goes here' };
    case 'image':     return { ...base };
    case 'link':      return { ...base, url: '', title: '', host: '' };
    case 'accordion': return { ...base, text: 'Reveal on cue', body: 'Beats can open this, and so can a click.', open: false };
    case 'board':     return { ...base, boardId: null, boardName: 'Pick a canvas' };
    case 'widget':    return { ...base, file: null, height: 260 };
    case 'divider':   return { ...base };
    default:          return { ...base, text: '' };
  }
}

/** Components can nest (a toggle holds components), so lookups recurse. */
function findCmp(card, cmpId) {
  const walk = list => {
    for (let i = 0; i < list.length; i++) {
      if (list[i].id === cmpId) return { list, index: i, cmp: list[i] };
      if (list[i].children) { const hit = walk(list[i].children); if (hit) return hit; }
    }
    return null;
  };
  return card ? walk(card.components) : null;
}

/** Every component on a card, flattened, with its depth. */
function allCmps(card, list = card.components, depth = 0, out = []) {
  for (const k of list) {
    out.push({ cmp: k, depth });
    if (k.children) allCmps(card, k.children, depth + 1, out);
  }
  return out;
}

/* A new board is one empty card with the caret already in it.
 *
 * It used to be five cards of explanatory furniture — a title reading "A board
 * about something", a card explaining what a card is, a quote, an empty image —
 * so the first thing anyone did with a new board was delete all of it. A demo is
 * documentation, and documentation belongs in the panel that is already saying
 * "click a card, then click again inside it", not in someone's file. Opening a
 * board should be the same gesture as opening a notebook: you are writing. */
function starterBoard() {
  return {
    id: nid('b'), name: 'Untitled canvas',
    links: [], arrows: [],
    cards: [newCard({ x: 0, y: 0, components: [{ ...newComponent('text'), text: '' }] })],
  };
}

// ---------------------------------------------------------------- store

/** An open run of typing has no id until it settles; it stands in the unconfirmed list under this one. */
const RUN_HID = '\0run';
/** How long a card we made counts as "a moment ago" when another canvas's card arrives. */
const RECENT_CARD_MS = 10000;

/** Two cards sit on top of each other (sizes are measured; before that, a card's usual size). */
function cardsOverlap(a, b) {
  return a.x < b.x + (b._w || DEFAULT_W) && a.x + (a._w || DEFAULT_W) > b.x
      && a.y < b.y + (b._h || 120) && a.y + (a._h || 120) > b.y;
}

/** The first y, at or below `y`, where a new card at `x` does not sit on another card. */
function clearY(x, y, except = null) {
  const hits = (py) => Atlas.board.cards.some((c) => c.id !== except
    && x < c.x + (c._w || DEFAULT_W) + 16 && x + DEFAULT_W + 16 > c.x
    && py < c.y + (c._h || 120) + 16 && py + 120 > c.y);
  for (let i = 0; i < 60 && hits(y); i++) y += 40;
  return y;
}

const Atlas = {
  board: null,
  sel: { cardId: null, cmpId: null },
  log: [],            // {label, inverse, time, by} — newest last
  redoStack: [],
  historyLoaded: 0,   // how many lines of history.jsonl externalChange has looked at
  /* The newest op folded into `board`: the creation time of the last op this canvas
     has applied, from the snapshot onward. A saved snapshot carries it, so a reload
     replays exactly the ops after it. */
  cursor: 0,
  run: null,          // the open run of coalesced edits, see armRun()
  runTimer: null,
  /* Our own entries, by id, until the server's copy comes back. Counting them
     instead broke when an agent's line landed while ours sat in Store's 350ms
     buffer: the agent's op was skipped, and ours was later replayed a second time.
     They are also the changes receive() takes off and puts back on top of the
     server's order, so each keeps the entry that was sent and the log entry whose
     inverse has to follow it: { entry, holder }. */
  ownHist: new Map(),
  /* Cards this canvas made a moment ago, by id. A card someone else made at the
     same moment lands in the same place, and receive() makes room for one of them. */
  recentCards: new Map(),
  /* Several cards selected at once, by id: two or more, and then nothing is in `sel`.
     One card is an ordinary selection, so everything that works on "the selected
     card" keeps working without knowing this exists. */
  picked: new Set(),
  listeners: [],

  on(fn) { this.listeners.push(fn); },
  emit() { for (const f of this.listeners) f(); paintUndo(); },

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
    return findCmp(this.card(cardId), cmpId)?.cmp ?? null;
  },
  get sc() { return this.card(this.sel.cardId); },
  get sk() { return this.component(this.sel.cardId, this.sel.cmpId); },

  /* Moving the highlight from one part of a card to another is not a structural
     change: whether text is editable depends on the card being selected, not on
     which part of it is, so every word on that card was already editable before
     the click and still is after. Rebuilding it would throw away the element the
     click is on its way into — which is what made clicking straight from one
     piece of text into another land on nothing, and drop whatever was typed next
     onto the canvas as shortcuts. Only the highlight moves. */
  select(cardId, cmpId = null) {
    const many = this.picked.size > 0;
    this.picked.clear();
    if (!many && this.sel.cardId === cardId && this.sel.cmpId === cmpId && !this.sel.arrowId) return;
    const sameCard = !many && cardId && this.sel.cardId === cardId && !this.sel.arrowId;
    this.sel = { cardId, cmpId, arrowId: null };
    if (sameCard && markSelected()) drawSidebar();
    else this.emit();
  },

  /** Select these cards together. Fewer than two is an ordinary selection. */
  pick(ids) {
    const list = [...new Set(ids)].filter(id => this.board.cards.some(c => c.id === id));
    if (list.length < 2) { this.select(list[0] ?? null, null); return; }
    this.picked = new Set(list);
    this.sel = { cardId: null, cmpId: null, arrowId: null };
    this.emit();
  },

  /* `quiet` updates the model and the file but does not redraw.
   *
   * Typing is the one change the screen already shows: the letters are in the
   * contenteditable before we hear about them. Redrawing would rebuild the card
   * from the model and throw away the very element being typed into, so the model
   * follows the writing silently and the redraw waits until the caret leaves. */
  apply(op, { label, record = true, reflow = true, by = 'user', coalesce = null, quiet = false } = {}) {
    if (window.READONLY) { flash('View only: you cannot change this canvas'); return null; }
    safePlaces(op);
    const inverse = runOp(this, op);
    if (record) {
      // Holding an arrow key, or typing, is one undo step, and one durable operation
      // carrying the latest state. The run is written when it ends (settleRun).
      const last = this.log[this.log.length - 1];
      if (coalesce && last && last.coalesce === coalesce && Date.now() - last.time < 1200 && this.run?.entry === last) {
        last.time = Date.now();
        // One step from the text the run began on to the text now (KOB-101): the first
        // edit's starting point, and an inverse that knows the latest words.
        this.run.op = op.base && this.run.op.base ? { ...op, base: { ...op.base, ...this.run.op.base } } : op;
        if (inverse.base) this.run.inverse.base = { ...this.run.inverse.base, ...inverse.base };
        this.armRun();
        pendingReflow = pendingReflow || reflow;
        if (!quiet) this.emit();
        save();
        return inverse;
      }
      this.settleRun();
      const entry = { label: label || (Object.hasOwn(LABELS, op.type) ? LABELS[op.type] : op.type), inverse, time: Date.now(), by, coalesce };
      if (op.type === 'createCard' && !op.parentId && op.card?.id) this.recentCards.set(op.card.id, Date.now());
      this.log.push(entry);
      // History lives in the file. Memory only needs enough to undo comfortably.
      if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
      this.redoStack.length = 0;
      if (coalesce) {
        this.run = { entry, op, inverse, by, label: entry.label };
        this.armRun();
      } else {
        // The durable record. Every operation, forever, append-only.
        this.appendOwn({ t: entry.time, by, label: entry.label, op, inv: inverse }, entry);
      }
    }
    pendingReflow = pendingReflow || reflow;
    if (!quiet) this.emit(); else paintUndo();
    save();
    return inverse;
  },

  /* A run of coalesced edits (typing a word, holding an arrow key) is one undo step.
     Its durable operation is the last state written, with the inverse of the first:
     replaying it gives the final text, and undoing it gives back what was there
     before the run. Writing each keystroke instead would be a write per letter. */
  armRun() {
    clearTimeout(this.runTimer);
    this.runTimer = setTimeout(() => this.settleRun(), 1200);
  },

  /** Write the open run's durable operation, if there is one. */
  settleRun() {
    clearTimeout(this.runTimer);
    const r = this.run;
    if (!r) return;
    this.run = null;
    this.appendOwn({ t: r.entry.time, by: r.by, label: r.label, op: r.op, inv: r.inverse }, r.entry);
  },

  /** Local expansion of toggles and accordions, for viewers who cannot persist an edit.
   *  Not part of the board: it is only what this viewer is looking at. */
  viewOpen: new Map(),

  /** Pending work this canvas still owes the server: an open run, and ops buffered
   *  or in flight. The page reads this as a count, so the snapshot is never taken
   *  while one of our changes is not yet confirmed. */
  unconfirmed() {
    return this.ownHist.size + (this.run ? 1 : 0);
  },

  /* Undo takes back this page's own latest change. Someone else's that came after it
     stays (KOB-101): theirs are in the log for the History tab and revertTo. */
  undo() {
    if (window.READONLY) { flash('View only: you cannot change this canvas'); return false; }
    this.settleRun();
    const i = this.log.findLastIndex(x => !x.theirs);
    if (i < 0) return false;
    this.takeBack(this.log.splice(i, 1)[0]);
    return true;
  },

  /** Apply one log entry's inverse, as a change of ours that redo can put back. */
  takeBack(e) {
    /* Half-typed text belongs to the state being undone. Left noted, it was
       written straight back the moment the caret left the card, so undoing while
       still in the sentence you were writing appeared to do nothing at all. */
    pending = null;
    safePlaces(e.inverse);
    const back = runOp(this, e.inverse);
    const redo = { label: e.label, inverse: back, time: Date.now() };
    this.redoStack.push(redo);
    // An undo is itself an operation in the record. Nothing is ever erased from
    // history; the board moves forward to a previous state.
    this.appendOwn({ t: Date.now(), by: 'user', label: 'Undo ' + e.label, op: e.inverse, inv: back, undo: true }, redo);
    pendingReflow = !placesOnly(e.inverse);
    this.emit(); save();
  },

  redo() {
    if (window.READONLY) { flash('View only: you cannot change this canvas'); return false; }
    this.settleRun();
    const e = this.redoStack.pop();
    if (!e) return false;
    pending = null;                       // as undo, for the same reason
    safePlaces(e.inverse);
    const back = runOp(this, e.inverse);
    const again = { label: e.label, inverse: back, time: Date.now() };
    this.log.push(again);
    this.appendOwn({ t: Date.now(), by: 'user', label: 'Redo ' + e.label, op: e.inverse, inv: back }, again);
    pendingReflow = !placesOnly(e.inverse);
    this.emit(); save();
    return true;
  },

  /** Send an operation to the record, tagged so receive() knows it when it comes back.
   *  `holder` is the undo or redo entry that carries its inverse. */
  appendOwn(entry, holder, group = '', top = holder) {
    /* A batch is one undo step here and never reaches the server: its parts are stored
       as the ordinary operations they are. Each part's inverse lives in the batch's
       inverse, which runs backwards, so a rebase that rewrites one writes it there.
       The parts share a group at the front of their ids, so a reloaded history, and
       another canvas, make them one undo step again (see logChanges). */
    if (entry.op.type === 'batch') {
      const n = entry.op.ops.length;
      group ||= nid('g') + Date.now().toString(36);
      entry.op.ops.forEach((op, i) => {
        const j = n - 1 - i;
        const slot = { set inverse(v) { holder.inverse.ops[j] = v; } };
        this.appendOwn({ ...entry, op, inv: entry.inv.ops[j] }, slot, group, top);
      });
      return;
    }
    entry.hid = (group ? group + '~' : '') + nid('h') + Date.now().toString(36);
    safePlaces(entry.op);
    safePlaces(entry.inv);
    if (entry.op?.patch) unsetting(entry.op);
    if (entry.inv?.patch) unsetting(entry.inv);
    this.ownHist.set(entry.hid, { entry, holder, top });
    Store.appendHistory(entry);
  },

  /** Called by the shell before quitting, and before switching boards. */
  flush() { this.settleRun(); return Store.flushAll(); },

  /** An agent asked for a particular board. */
  async openPath(target) {
    if (!target) return;
    await UI.refresh();
    UI.go('board', { path: target });
    UI.toast('Opened by an agent');
  },

  /** Ops from the server, in its order: someone else's — a person in another tab, or
   *  an agent — and our own coming back. The page around the canvas pushes them.
   *
   *  Our own changes are on the board already, ahead of the server's order. When
   *  someone else's change arrives, ours come off, the server's go on in its order,
   *  and ours that are still unconfirmed go back on top (see rebase.js). Applying
   *  theirs on top of ours, as this did, left each canvas with the same changes in a
   *  different order, so two people editing one card's text each saw the other's. */
  receive(entries) {
    let unreadable = 0;
    const sel = this.sel, picked = [...this.picked];
    for (const e of entries) {
      if (!e || typeof e !== 'object') continue;
      // Every entry, ours included, is now folded into the board: the cursor says so.
      if (typeof e.t === 'number' && e.t > this.cursor) this.cursor = e.t;
      if (e.op) { safeStored(e.op); safeStored(e.inv); }
      e.label = historyLabel(e.label);
    }
    // What is unconfirmed, oldest first. An open run of typing is the newest of it.
    const run = this.run;
    const pending = [...this.ownHist.values()].map(({ entry }) => ({ hid: entry.hid, op: entry.op, inv: entry.inv }));
    if (run) pending.push({ hid: RUN_HID, op: run.op, inv: run.inverse });
    const holders = new Map([...this.ownHist.values()].map(({ entry, holder }) => [entry.hid, holder]));
    const tops = new Map([...this.ownHist.values()].map(({ entry, top }) => [entry.hid, top]));
    const done = Rebase.fold({
      pending,
      entries,
      valid: (op) => !!opFor(op?.type),
      apply: (op) => runOp(this, op),
      // The inverse of a change that went back on is relative to the board it now sits on.
      reapplied: (item, inverse) => {
        safePlaces(inverse);
        if (item.hid === RUN_HID) { run.inverse = inverse; run.entry.inverse = inverse; return; }
        const own = this.ownHist.get(item.hid);
        if (own) own.entry.inv = inverse;
        const holder = holders.get(item.hid);
        if (holder) holder.inverse = inverse;
      },
    });
    for (const own of done.confirmed) this.ownHist.delete(own.hid);
    followRemoteMoves(done.fresh.map(e => e.op));
    // Putting changes back on the board selects what they make (createCard does); the selection stays yours.
    this.sel = sel && (!sel.cardId || this.card(sel.cardId)) ? sel : { cardId: null, cmpId: null };
    this.picked = new Set(picked.filter(id => this.card(id)));
    if (this.picked.size < 2) this.picked.clear();
    for (const { entry, error } of done.skipped) {
      // One malformed entry is skipped and counted. The rest of the batch still applies.
      unreadable++;
      Store.log(error ? 'op failed: ' + error.message : 'skipped op: ' + JSON.stringify(entry.op && entry.op.type));
    }
    /* Others' changes go into the undo log where the server put them: before any of
       ours that the server ordered after them, and before ours still unconfirmed. Added
       at the end, undo took theirs off first with an inverse meant for the board under
       ours, and the text went back past both edits. */
    if (done.fresh.length) {
      const fresh = new Set(done.fresh), later = new Set();
      let seen = false;
      for (const e of entries) {
        if (fresh.has(e)) seen = true;
        else if (seen && e && tops.has(e.hid)) later.add(tops.get(e.hid));
      }
      for (const { top } of this.ownHist.values()) later.add(top);
      if (this.run) later.add(this.run.entry);
      const at = this.log.findIndex(x => later.has(x));
      this.log.splice(at < 0 ? this.log.length : at, 0, ...logChanges(done.fresh.map(e =>
        ({ hid: e.hid, label: e.label, inverse: done.inverses.get(e) ?? e.inv, time: e.t, by: e.by || 'someone', theirs: true }))));
    }
    // Remote changes are not a history for this viewer to keep forever.
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300);
    // The snapshot must describe the board as it now stands, with the cursor it stands at.
    if (!window.READONLY && (done.fresh.length || done.confirmed.length)) save();
    if (unreadable) flash(`${unreadable} change${unreadable === 1 ? '' : 's'} could not be read and ${unreadable === 1 ? 'was' : 'were'} skipped`);
    if (!done.fresh.length) return;
    pendingReflow = true;
    this.emit();
    const who = [...new Set(done.fresh.map((e) => e.by).filter(Boolean))];
    // Counted as the History tab counts them: the parts of one batch, or of one agent's call, are one change.
    const steps = done.fresh.filter((e, i) => !groupOf(e.hid) || groupOf(e.hid) !== groupOf(done.fresh[i - 1]?.hid)).length;
    if (entries.initial !== true) flash(`${steps} change${steps === 1 ? '' : 's'} from ${who.join(', ') || 'someone'}`);
    // Cards made in two canvases at once land in the same place; one of them steps aside.
    this.makeRoom(done.fresh.filter((e) => e.op.type === 'createCard' && !e.op.parentId && e.op.card?.id).map((e) => e.op.card.id));
  },

  /** Place our new cards against the merged layout: any we made a moment ago that sit on
   *  top of a card that has just arrived move to the first clear spot below. Both canvases
   *  see the same two cards, and only the one with the larger id moves (Rebase.makeRoom). */
  makeRoom(arrived) {
    const now = Date.now();
    for (const [id, at] of this.recentCards) if (now - at > RECENT_CARD_MS) this.recentCards.delete(id);
    if (!arrived.length || !this.recentCards.size || window.READONLY) return;
    const theirs = arrived.map((id) => this.card(id)).filter(Boolean);
    const mine = [...this.recentCards.keys()].map((id) => this.card(id)).filter((c) => c && !arrived.includes(c.id));
    for (const c of Rebase.makeRoom(mine, theirs, cardsOverlap).sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const y = clearY(c.x, c.y, c.id);
      if (y !== c.y) this.apply({ type: 'moveCard', cardId: c.id, x: c.x, y }, { label: 'Make room', reflow: false });
    }
  },

  /** Step the board back to just after log entry `index`. */
  revertTo(index) {
    if (window.READONLY) { flash('View only: you cannot change this canvas'); return; }
    this.settleRun();
    // Everyone's changes after it, theirs too: this is the board as it was then.
    while (this.log.length - 1 > index) this.takeBack(this.log.pop());
    flash('Reverted');
  },

  reset() { newBoard(null); },

  /* Menu commands all arrive here, and most of them are about a board. The menu
     bar takes a key equivalent before the page ever sees it. Text editors keep
     their own Undo/Redo; with no editor focused, canvas commands require a
     board. "Tidy Board" with no board open is worth saying out loud. */
  menu(cmd) {
    // Native menu equivalents arrive before the page's key handler. Keep text
    // editing in the focused editor instead of changing the underlying board
    // (or silently ignoring Undo on a note, task title, or message draft).
    const focused = document.activeElement;
    if ((cmd === 'undo' || cmd === 'redo') && focused &&
        (focused.isContentEditable || /^(INPUT|TEXTAREA)$/.test(focused.tagName))) {
      document.execCommand(cmd);
      return;
    }
    if (BOARD_ONLY.has(cmd) && !onBoard()) {
      if (!QUIET.has(cmd)) UI.toast('Open a canvas first');
      return;
    }
    if (Object.hasOwn(MENU, cmd)) MENU[cmd]();
  },
};

const onBoard = () => UI.route.name === 'board' && !!Atlas.board;
const BOARD_ONLY = new Set(['undo', 'redo', 'delete', 'deleteCard', 'duplicate', 'newCard', 'selectAll',
  'present', 'tidy', 'arrange', 'fit', 'zoomIn', 'zoomOut', 'zoom100', 'toggleSide',
  'toggleFlow', 'togglePush', 'toggleWrap', 'newWidget', 'reveal', 'inspect', 'reverseArrow', 'zoomSelection', 'connect',
  'labelArrow', 'shapes', 'overview', 'frame']);
const QUIET = new Set(['undo', 'redo', 'delete', 'deleteCard']);

const LABELS = {
  setChrome: 'Card style', moveCard: 'Move card', resizeCard: 'Resize card',
  addComponent: 'Add component', removeComponent: 'Remove component',
  moveComponent: 'Reorder component', placeComponent: 'Move component', patchComponent: 'Edit component',
  createCard: 'New card', deleteCard: 'Delete card', setTheme: 'Theme', setBoard: 'Board',
  createArrow: 'Connect cards', deleteArrow: 'Remove arrow', moveCards: 'Move cards',
  setFrame: 'Frame', batch: 'Change cards',
};

/* A key a change removes is listed in `unset`, not written as undefined: undefined
   vanishes when the change is stored as JSON, so after a reload, or in another
   canvas, undoing a text size left it set. Moves undefined values out of `patch`. */
function unsetting(op, extra = []) {
  const gone = new Set([...(op.unset || []), ...extra]);
  for (const [key, v] of Object.entries(op.patch || {})) if (v === undefined) { delete op.patch[key]; gone.add(key); }
  if (gone.size) op.unset = [...gone]; else delete op.unset;
  return op;
}

/** The change named `type`, if it is one of the canvas's own: never a name every object has (constructor). */
const opFor = type => (typeof type === 'string' && Object.hasOwn(OPS, type) ? OPS[type] : null);
/** Apply a change, or throw when it is not one: the callers skip it (rebase.js) or stop (replayedInverses). */
function runOp(A, op) {
  const run = opFor(op?.type);
  if (!run) throw new Error('Not a canvas operation');
  return run(A, op);
}

const OPS = {
  setChrome(A, op) {
    const c = A.card(op.cardId), before = { ...c.chrome };
    Object.assign(c.chrome, op.patch);
    for (const key of op.unset || []) delete c.chrome[key];
    return unsetting({ type: 'setChrome', cardId: op.cardId, patch: before },
                     [...Object.keys(op.patch || {}), ...(op.unset || [])].filter(key => !(key in before)));
  },
  /** One drag can displace several cards. They undo together or not at all. */
  moveCards(A, op) {
    const before = op.moves.map(m => {
      const c = A.card(m.cardId);
      return c ? { cardId: m.cardId, x: c.x, y: c.y } : null;
    }).filter(Boolean);
    for (const m of op.moves) {
      const c = A.card(m.cardId);
      if (c) { c.x = m.x; c.y = m.y; }
    }
    return { type: 'moveCards', moves: before };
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
    if (!c) return { type: 'noop' };
    if (!plain(op.component) || !Array.isArray(c.components)) throw new Error('Not a part');
    // A toggle is a container, so a component can be added inside one.
    const parent = op.parentCmpId ? findCmp(c, op.parentCmpId)?.cmp : null;
    const list = parent ? (parent.children ||= []) : c.components;
    list.splice(op.index == null ? list.length : op.index, 0, op.component);
    A.sel = { cardId: op.cardId, cmpId: op.component.id };
    A.picked.clear();
    return { type: 'removeComponent', cardId: op.cardId, cmpId: op.component.id };
  },
  removeComponent(A, op) {
    const hit = findCmp(A.card(op.cardId), op.cmpId);
    if (!hit) return { type: 'noop' };
    const parent = allCmps(A.card(op.cardId)).find(x => x.cmp.children === hit.list);
    hit.list.splice(hit.index, 1);
    if (A.sel.cmpId === op.cmpId) A.sel.cmpId = null;
    return { type: 'addComponent', cardId: op.cardId, parentCmpId: parent?.cmp.id ?? null,
             index: hit.index, component: hit.cmp };
  },
  /** Move a component to any position, including into or out of a toggle. */
  placeComponent(A, op) {
    const card = A.card(op.cardId);
    const hit = findCmp(card, op.cmpId);
    if (!hit) return { type: 'noop' };
    const owner = allCmps(card).find(x => x.cmp.children === hit.list);
    const from = { parentCmpId: owner?.cmp.id ?? null, index: hit.index };

    hit.list.splice(hit.index, 1);
    const parent = op.parentCmpId ? findCmp(card, op.parentCmpId)?.cmp : null;
    const target = parent ? (parent.children ||= []) : card.components;
    target.splice(Math.max(0, Math.min(op.index, target.length)), 0, hit.cmp);
    return { type: 'placeComponent', cardId: op.cardId, cmpId: op.cmpId, ...from };
  },
  moveComponent(A, op) {
    const hit = findCmp(A.card(op.cardId), op.cmpId);
    if (!hit) return { type: 'noop' };
    const to = Math.max(0, Math.min(hit.list.length - 1, op.to));
    const from = hit.index;
    const [k] = hit.list.splice(from, 1);
    hit.list.splice(to, 0, k);
    return { type: 'moveComponent', cardId: op.cardId, cmpId: op.cmpId, to: from };
  },
  patchComponent(A, op) {
    const k = A.component(op.cardId, op.cmpId);
    if (!k) return { type: 'noop' };
    const before = {};
    const keys = [...Object.keys(op.patch || {}), ...(op.unset || [])];
    for (const key of keys) before[key] = k[key];
    /* Text written from an older copy (`base`) is merged with what others wrote since,
       so two people writing in one card both keep their words (KOB-101). */
    const base = op.base && typeof op.base === 'object' ? op.base : {};
    const wrote = {};
    for (const [key, v] of Object.entries(op.patch || {})) {
      if (v === undefined) { delete k[key]; continue; }   // undefined means "inherit"
      const merges = typeof v === 'string' && typeof base[key] === 'string';
      k[key] = merges && typeof k[key] === 'string' ? Rebase.mergeText(base[key], k[key], v) : v;
      if (merges && typeof before[key] === 'string') wrote[key] = k[key];
    }
    for (const key of op.unset || []) delete k[key];
    const inverse = unsetting({ type: 'patchComponent', cardId: op.cardId, cmpId: op.cmpId, patch: before });
    // Undoing it later takes out only these words, whatever others have written since.
    if (Object.keys(wrote).length) inverse.base = wrote;
    return inverse;
  },
  createCard(A, op) {
    const list = op.parentId ? A.card(op.parentId)?.children : A.board.cards;
    if (!list) return { type: 'noop' };
    if (!plain(op.card) || typeof op.card.id !== 'string' || !op.card.id) throw new Error('Not a card');
    // Where it goes, not simply last. Undoing a delete has to give back the
    // board that was there, and a board holding the same cards in a different
    // order is a different board — it draws in a different order, it saves to a
    // different file, and a second undo on top of it no longer lines up.
    const at = op.index == null ? list.length : Math.max(0, Math.min(op.index, list.length));
    list.splice(at, 0, op.card);
    if (op.arrows?.length) {
      const arrows = A.board.arrows = A.board.arrows || [];
      for (const a of op.arrows) {
        // History written before an arrow carried its place holds bare arrows. One that does not join two
        // cards is left out, as the server leaves it out.
        if (a && a.arrow) { if (arrowOk(a.arrow)) arrows.splice(Math.max(0, Math.min(a.index, arrows.length)), 0, a.arrow); }
        else if (arrowOk(a)) arrows.push(a);
      }
    }
    A.sel = { cardId: op.card.id, cmpId: null };
    A.picked.clear();
    return { type: 'deleteCard', cardId: op.card.id };
  },
  deleteCard(A, op) {
    const f = A.find(op.cardId);
    if (!f) return { type: 'noop' };
    const index = f.list.indexOf(f.card);
    f.list.splice(index, 1);
    /* An arrow to nowhere is worse than no arrow. Carry them in the inverse,
       each with the place it held, so undo gives back the connections and gives
       them back where they were. The inverse is the only record of any of this:
       writing it onto the op, which is what this did, meant the op had to be the
       same object on the way back — which it is not when it comes off disk. */
    const arrows = A.board.arrows || [];
    const orphaned = [];
    for (let i = arrows.length - 1; i >= 0; i--) {
      const a = arrows[i];
      if (a.from.cardId === op.cardId || a.to.cardId === op.cardId) {
        orphaned.unshift({ index: i, arrow: a });
        arrows.splice(i, 1);
      }
    }
    A.board.arrows = arrows;
    if (A.sel.cardId === op.cardId) A.sel = { cardId: null, cmpId: null };
    A.picked.delete(op.cardId);
    return { type: 'createCard', parentId: f.parent?.id ?? null, index, card: f.card, arrows: orphaned };
  },
  /** Several changes as one undo step. Only this canvas sees it whole: appendOwn stores the parts. */
  batch(A, op) {
    return { type: 'batch', ops: op.ops.map(o => runOp(A, o)).reverse() };
  },
  createArrow(A, op) {
    if (!arrowOk(op.arrow)) throw new Error('Not an arrow');
    const list = A.board.arrows = A.board.arrows || [];
    // Its place, as with a card: undoing a removal has to give back the board
    // that was there, not one holding the same arrows in a different order.
    const at = op.index == null ? list.length : Math.max(0, Math.min(op.index, list.length));
    list.splice(at, 0, op.arrow);
    return { type: 'deleteArrow', arrowId: op.arrow.id };
  },
  deleteArrow(A, op) {
    const list = A.board.arrows || [];
    const i = list.findIndex(x => x.id === op.arrowId);
    if (i < 0) return { type: 'noop' };
    const [gone] = list.splice(i, 1);
    if (A.sel.arrowId === op.arrowId) A.sel.arrowId = null;
    return { type: 'createArrow', index: i, arrow: gone };
  },
  /* Boards had themes once. Old history still replays this, so it is kept as a record
     on the board; nothing reads it any more. */
  setTheme(A, op) {
    const before = A.board.theme;
    A.board.theme = op.theme;
    return { type: 'setTheme', theme: before };
  },
  setBoard(A, op) {
    const before = {};
    for (const k of [...Object.keys(op.patch || {}), ...(op.unset || [])]) before[k] = A.board[k];
    Object.assign(A.board, op.patch);
    for (const k of op.unset || []) delete A.board[k];
    return unsetting({ type: 'setBoard', patch: before });
  },
  /* A frame round some cards (KOB-105), put, changed or taken away whole by its id, so two people
     framing different cards never undo each other. No `frame` takes it away, and `index` puts one
     back where it was. */
  setFrame(A, op) {
    if (typeof op.frameId !== 'string' || (op.frame != null && (typeof op.frame !== 'object' || Array.isArray(op.frame)))) {
      throw new Error('Not a frame');
    }
    const list = Array.isArray(A.board.frames) ? A.board.frames : [];
    const i = list.findIndex(f => f && f.id === op.frameId);
    const before = i < 0 ? null : list[i];
    if (i >= 0) list.splice(i, 1);
    if (op.frame) {
      const at = op.index == null ? (i < 0 ? list.length : i) : Math.max(0, Math.min(op.index, list.length));
      list.splice(at, 0, { ...op.frame, id: op.frameId });
    }
    A.board.frames = list;
    return before ? { type: 'setFrame', frameId: op.frameId, frame: before, index: i } : { type: 'setFrame', frameId: op.frameId };
  },
  noop() { return { type: 'noop' }; },
};

/* Ids are written into markup unescaped (data-k, data-c, element ids, CSS
   selectors), and board.json and history.jsonl can be written by an agent or any
   editor. Every id that arrives from disk is forced into [A-Za-z0-9_-] first.
   The rewrite is deterministic, so references between cards and arrows agree.
   An id that is not a string (a number, a list, an object) becomes one, so it
   cannot turn into text later in a template. */
const ID_OK = /^[A-Za-z0-9_-]{1,64}$/;
const isIdKey = k => k === 'id' || k.endsWith('Id');
function safeIds(x) {
  if (Array.isArray(x)) { for (const v of x) safeIds(v); return x; }
  if (!x || typeof x !== 'object') return x;
  for (const k of Object.keys(x)) {
    // A key named __proto__ is not data the canvas keeps: assigned, it would set what the object inherits.
    if (k === '__proto__') { delete x[k]; continue; }
    const v = x[k];
    if (isIdKey(k) && v != null && typeof v !== 'string') {
      x[k] = typeof v === 'number' && Number.isFinite(v) ? String(v).replace(/[^A-Za-z0-9_-]/g, '_') : '_';
    } else if (typeof v === 'string' && isIdKey(k) && !ID_OK.test(v)) {
      x[k] = (v.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64)) || '_';
    } else if (v && typeof v === 'object') safeIds(v);
  }
  return x;
}

/* Card places and sizes are written into markup too: the card's style attribute
   (left, top, width, height) and the points of its arrows' SVG. They arrive from the
   same places as ids, so a string there ("0;position:fixed;inset:0" or a quote and a
   tag) would add styles or markup to every viewer's canvas. Every place and size from
   disk or from another person is forced to a finite number first. A missing one stays
   missing: cards with no place are laid out on open. A text field's `marks` is not a
   place: its `h` is the text's print (a string), so the walk leaves it alone.
   A card's width and height are objects ({ mode, value }); a part's (a widget's
   height) is a bare number. Either way a size that is not a number is made one.
   A card's measured size (_w, _h) is drawn into its arrows, so it counts as a place.
   The canvas's own changes go through the same walk before they are applied and sent,
   so a place it saves is always a number the server takes (within 1e7 either way). */
const PLACE_KEYS = new Set(['x', 'y', 'w', 'h', '_w', '_h']);
const NOT_PLACES = new Set(['marks']);
const SIZE_KEYS = new Set(['width', 'height']);
const place = v => Safe.number(v, -1e7, 1e7, 0);
function safePlaces(x) {
  if (Array.isArray(x)) { for (const v of x) safePlaces(v); return x; }
  if (!x || typeof x !== 'object') return x;
  for (const k of Object.keys(x)) {
    const v = x[k];
    if (NOT_PLACES.has(k)) continue;
    if (PLACE_KEYS.has(k) && v != null) x[k] = place(v);
    else if (SIZE_KEYS.has(k) && v && typeof v === 'object' && !Array.isArray(v)) {
      if (v.value != null) v.value = place(v.value);
    } else if (SIZE_KEYS.has(k) && v != null) x[k] = place(v);
    else if (v && typeof v === 'object') safePlaces(v);
  }
  return x;
}

/* Shapes. The canvas reads every card as having its chrome, its two sizes, its parts and its cards inside
   it, every part's lists as lists of words, and every arrow as joining two cards. A board, a change or a
   history line that says otherwise (an editor's or an agent's mistake, or a board written by hand) still
   draws: each value arriving is given the shape the canvas reads:
   a card or part that is not an object is left out, a missing chrome or size is the new card's, a list that
   is not one is empty, and an arrow without two ends is left out. Values that are right are kept as they
   are. A change whose card, part or arrow is not an object is left for OPS to refuse, as the server does. */
const plain = v => !!v && typeof v === 'object' && !Array.isArray(v);
const words = v => (typeof v === 'string' ? v : v == null ? '' : String(v));
/* A card with no id gets the first of _card1, _card2… that no card in what arrived, or on the board, has. */
let shapeCount = 0, shapeTaken = new Set();
function freeCardId() {
  let id;
  do id = `_card${++shapeCount}`; while (shapeTaken.has(id));
  shapeTaken.add(id);
  return id;
}
function cardIdsIn(list, into, depth = 0) {
  if (!Array.isArray(list) || depth > 100) return into;
  for (const c of list) if (plain(c)) { if (typeof c.id === 'string') into.add(c.id); cardIdsIn(c.children, into, depth + 1); }
  return into;
}
function shapePart(k, depth = 0) {
  if (!plain(k) || depth > 100) return null;
  for (const key of ['text', 'body', 'title']) if (key in k && typeof k[key] !== 'string') k[key] = words(k[key]);
  if ('items' in k || k.kind === 'bullets' || k.kind === 'checklist') k.items = Array.isArray(k.items) ? k.items.map(words) : [];
  if ('done' in k && !Array.isArray(k.done)) k.done = [];
  if ('children' in k) {
    if (Array.isArray(k.children)) k.children = k.children.map(x => shapePart(x, depth + 1)).filter(Boolean);
    else delete k.children;
  }
  return k;
}
function shapeCard(c, depth = 0) {
  if (!plain(c) || depth > 100) return null;
  // A card with no id gets one from its place in what arrived, so every copy of the board names it alike.
  if (typeof c.id !== 'string' || !c.id) c.id = freeCardId();
  if (!plain(c.chrome)) c.chrome = { background: true, border: true, fill: 'white' };
  // A size written as a bare number is that fixed size (safePlaces has made it a number within bound).
  if (!plain(c.width)) c.width = typeof c.width === 'number' ? { mode: 'fixed', value: c.width } : { mode: 'fixed', value: 380 };
  if (!plain(c.height)) c.height = typeof c.height === 'number' ? { mode: 'fixed', value: c.height } : { mode: 'hug' };
  c.components = Array.isArray(c.components) ? c.components.map(k => shapePart(k)).filter(Boolean) : [];
  c.children = Array.isArray(c.children) ? c.children.map(x => shapeCard(x, depth + 1)).filter(Boolean) : [];
  return c;
}
const endOk = e => plain(e) && typeof e.cardId === 'string';
/** An arrow joins two cards: an object with two ends, each naming a card. */
const arrowOk = a => plain(a) && endOk(a.from) && endOk(a.to);
function shapeArrow(a) {
  if (!arrowOk(a)) return null;
  if ('label' in a && typeof a.label !== 'string') delete a.label;
  return a;
}
const shapeCards = list => (Array.isArray(list) ? list.map(c => shapeCard(c)).filter(Boolean) : []);
const shapeArrows = list => (Array.isArray(list) ? list.map(shapeArrow).filter(Boolean) : []);
/** A board, or the fields a setBoard change puts on one. */
function shapeBoard(b, only = null) {
  const has = key => (only ? key in b : true);
  if (has('cards')) b.cards = shapeCards(b.cards);
  if (has('arrows')) b.arrows = shapeArrows(b.arrows);
  if (has('links')) b.links = Array.isArray(b.links) ? b.links : [];
  if ('name' in b && typeof b.name !== 'string') b.name = words(b.name);
  return b;
}
function shapeOp(op, depth = 0) {
  if (!plain(op) || depth > 100) return op;
  switch (op.type) {
    case 'createCard':
      // A card made by a change names itself: one with no id is left for OPS to refuse, as the server does.
      if (plain(op.card) && typeof op.card.id === 'string' && op.card.id) shapeCard(op.card);
      // An arrow the card's removal took with it comes back with it: each one, with its place, or bare.
      if ('arrows' in op) op.arrows = Array.isArray(op.arrows)
        ? op.arrows.filter(a => (plain(a) && 'arrow' in a ? shapeArrow(a.arrow) : shapeArrow(a))) : [];
      break;
    case 'addComponent': if (plain(op.component)) shapePart(op.component); break;
    case 'createArrow': if (plain(op.arrow) && !shapeArrow(op.arrow)) op.arrow = null; break;
    case 'patchComponent': if (plain(op.patch)) shapePart(op.patch); break;
    case 'setBoard': if (plain(op.patch)) shapeBoard(op.patch, true); break;
    case 'batch': if (Array.isArray(op.ops)) op.ops.forEach(o => shapeOp(o, depth + 1)); break;
  }
  return op;
}
/** A board or a change, made into the shapes the canvas reads. A change is named by one of the canvas's own
    types and holds no list of cards; anything else is read as a board, whatever else it holds. */
function safeShapes(x) {
  if (!plain(x)) return x;
  shapeCount = 0;
  const change = typeof x.type === 'string' && !!opFor(x.type) && !('cards' in x);
  shapeTaken = change ? cardIdsIn(Atlas.board?.cards, new Set()) : cardIdsIn(x.cards, new Set());
  return change ? shapeOp(x) : shapeBoard(x);
}

/** Everything that arrives from disk or from another person, before it is used. */
function safeStored(x) { return safeShapes(safePlaces(safeIds(x))); }

// ---------------------------------------------------------------- persistence
//
// board.json is a cache; history.jsonl is the durable record. Both go through
// Store, which is the only module that knows where anything lives.

function save() { Store.saveBoard(Atlas.board); }

/** Whether a change only puts cards in places (and the layout switch): Tidy and its
 *  undo. Reflowing after it would move the cards straight off the places it restored. */
const placesOnly = op => op.type === 'moveCard' || op.type === 'moveCards'
  || (op.type === 'setBoard' && Object.keys(op.patch || {}).concat(op.unset || []).every(k => k === 'flow'))
  || (op.type === 'batch' && op.ops.every(placesOnly));

/** The group a stored change belongs to: the parts of one batch share it (appendOwn). */
/** A history line's name as the history list shows it: text, or "Change". */
const historyLabel = label => (typeof label === 'string' && label ? label : 'Change');
const groupOf = hid => typeof hid === 'string' && hid.includes('~') ? hid.slice(0, hid.indexOf('~')) : null;

/** Changes that were stored one by one, as undo steps: the parts of one batch
 *  together as one step, undone last part first. */
function logChanges(changes) {
  const steps = [];
  let last = null;
  for (const c of changes) {
    const group = groupOf(c.hid);
    if (group && last?.group === group) { last.inverse.ops.unshift(c.inverse); continue; }
    last = { label: historyLabel(c.label), inverse: group ? { type: 'batch', ops: [c.inverse] } : c.inverse,
             time: c.time || Date.now(), by: c.by };
    if (c.theirs) last.theirs = true;   // someone else's: Undo leaves it be
    if (group) Object.defineProperty(last, 'group', { value: group, enumerable: false });
    steps.push(last);
  }
  return steps;
}

/* Keys in any order: two boards that hold the same things are the same board. */
const sameValue = (a, b) => JSON.stringify(a, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x < y ? -1 : 1)) : v)
  === JSON.stringify(b, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([x], [y]) => x < y ? -1 : 1)) : v);

/* The inverses a reloaded history needs. Each stored inverse is the one its maker's
   canvas had when it sent the change; when two people changed the same thing at
   once, the server's order can make it the wrong one (the canvas that was open
   rebased it, see rebase.js). So walk the board back from the snapshot with the
   stored inverses, then forward again with the changes, and take the inverses that
   walk produces. If the forward walk does not end on the snapshot, keep the stored
   ones. */
function replayedInverses(entries, board) {
  const sim = { board: structuredClone(board), sel: { cardId: null, cmpId: null }, picked: new Set(),
                find: Atlas.find, card: Atlas.card, component: Atlas.component };
  try {
    for (let i = entries.length - 1; i >= 0; i--) {
      const inv = entries[i].inv;
      if (!opFor(inv.type)) return null;
      runOp(sim, structuredClone(inv));
    }
    const out = entries.map(e => runOp(sim, structuredClone(e.op)));
    return sameValue(sim.board, board) ? out : null;
  } catch {
    return null;
  }
}

/** Undo steps from a board's durable history, which ends at `board`. */
function historySteps(text, board) {
  const entries = Store.parseHistory(text);
  const usable = entries.filter(e => e && e.inv && typeof e.inv === 'object');
  const recent = usable.slice(-300);   // the file is the record; memory holds the recent tail
  // A step the tail cuts through is left out whole, or undo would take back only part of it.
  const cut = usable.length > recent.length ? groupOf(usable[usable.length - recent.length - 1].hid) : null;
  while (cut && recent.length && groupOf(recent[0].hid) === cut) recent.shift();
  for (const e of recent) { safeStored(e.inv); if (e.op) safeStored(e.op); e.label = historyLabel(e.label); }
  // Nothing to replay is common (the hub sends the history after the board): a whole-board clone and compare for nothing.
  const replayed = board && recent.length > 0 && recent.every(e => e.op && typeof e.op === 'object') ? replayedInverses(recent, board) : null;
  const steps = logChanges(recent.map((e, i) =>
    ({ hid: e.hid, label: e.label, inverse: replayed?.[i] ?? e.inv, time: e.t, by: e.by || 'user', theirs: e.mine === false })));
  /* An undo is stored as the change it made, labelled "Undo …". Replayed as a change,
     the next undo after a reload put back what had been undone. It takes its step
     off the log instead, as it did when it was made; a redo goes back on under its
     own name, as it did then. */
  const log = [];
  for (const step of steps) {
    if (step.label.startsWith('Redo ')) step.label = step.label.slice(5);
    const undone = step.label.startsWith('Undo ') ? step.label.slice(5) : null;
    // The step an undo took back was its maker's own, unless a revert took back others' too.
    const own = undone === null ? -1 : log.findLastIndex(x => x.label === undone && !x.theirs === !step.theirs);
    const at = own >= 0 || undone === null ? own : log.findLastIndex(x => x.label === undone);
    if (at >= 0) log.splice(at, 1);
    else log.push(step);
  }
  return { log, count: entries.length };
}

/** Rebuild the in-memory log from the board's durable history. */
function hydrateHistory(text, board = Atlas.board) {
  const { log, count } = historySteps(text, board);
  Atlas.log = log;
  Atlas.historyLoaded = count;
  Atlas.ownHist.clear();
  Atlas.recentCards.clear();
  Atlas.redoStack = [];
  paintUndo();
}

/* The history of a board that opened without it. It goes under anything already in
   the log (changes since the snapshot, and any made since opening), and is replayed
   against the snapshot as it was read, which is where it ends. */
async function loadHistory(r, mine) {
  let text = '';
  try { text = await Store.readHistory(r.path, r.snapshotAt || 0); } catch { return; }
  if (mine !== openSeq || !text) return;
  let board = null;
  try { board = JSON.parse(r.board); } catch {}
  if (!board || !Array.isArray(board.cards)) return;
  safeStored(board);
  board.arrows = board.arrows || [];
  board.links = board.links || [];
  board.name = r.name || board.name;
  const { log, count } = historySteps(text, board);
  Atlas.log.unshift(...log);
  if (Atlas.log.length > 300) Atlas.log.splice(0, Atlas.log.length - 300);
  Atlas.historyLoaded = count;
  drawSidebar();
  paintUndo();
}

/* Which open is the current one.
 *
 * Opening a board waits on the shell twice — once to flush the board being left,
 * once to read the new one — and nothing stops a second board being asked for in
 * between. Whichever read finished last used to win and set `Store.path`, so
 * picking two boards quickly out of ⌘K could leave the path of one and the cards
 * of the other, and the next save wrote one board's contents over the other's
 * file. An open that has been overtaken now stops instead. */
let openSeq = 0;

async function openBoard(path) {
  const mine = ++openSeq;
  Atlas.settleRun();
  await Store.flushAll();
  let r;
  try {
    r = await Store.readBoard(path);
  } catch (e) {
    // Say so rather than leaving the window on a board that is no longer there.
    flash('Could not open that canvas. It may have been moved or archived.');
    Store.log?.('openBoard failed for ' + path + ': ' + (e?.message || e));
    return;
  }
  if (mine !== openSeq) return;          // another board was asked for while we read
  let board = null;
  try { board = JSON.parse(r.board); } catch {}
  if (!board || !Array.isArray(board.cards)) board = starterBoard();
  safeStored(board);
  board.arrows = board.arrows || [];
  board.links = board.links || [];
  board.name = r.name || board.name;

  Store.path = r.path;
  Store.name = r.name;
  Atlas.board = board;
  Atlas.cursor = r.snapshotAt || 0;
  Atlas.viewOpen.clear();
  // Routes are geometry belonging to the board that has just left. Kept, they
  // are a set of stale answers under the new board's arrow ids.
  forgetRoutes();
  await loadSizes();
  Atlas.sel = { cardId: null, cmpId: null };
  Atlas.picked.clear();
  hydrateHistory(r.history);
  // Once the log grows past its bound, fold everything older than the recent tail
  // into a single snapshot line. History before that point collapses to "restore
  // to here" rather than per-operation, and nothing is lost.
  if (Atlas.historyLoaded > 5000) {
    const res = await Store.compact(200, JSON.stringify(board));
    if (res?.compacted) {
      flash(`Compacted ${res.compacted} old history entries`);
      const again = await Store.readBoard(r.path);
      hydrateHistory(again.history);
    }
  }
  pendingReflow = true;
  Atlas.emit();
  Store.watch(r.path);
  if (Store.readHistory && !r.history) loadHistory(r, mine);
  Store.setTitle(r.name);
  Store.writeSettings({ ...settings, lastBoard: r.path });
  settings.lastBoard = r.path;
  camera.fit();
  stepFar(true);   // nothing on this board has been drawn: turning every card now costs nothing
  // A board made a moment ago is a board you are about to write in.
  if (typeOnOpen === r.path) { typeOnOpen = null; typeIn(board.cards[0]?.id); }
}

/* A board asked for by name, so `openBoard` knows to hand it the caret rather
   than leaving someone looking at an empty card wondering where to click. */
let typeOnOpen = null;

async function newBoard(parent) {
  Atlas.settleRun();
  await Store.flushAll();
  const board = starterBoard();
  const r = await Store.createBoard(parent ?? null, board.name, board);
  typeOnOpen = r.path;
  await UI.refresh();
  UI.go('board', { path: r.path });
  UI.toast('New canvas');
}

/* The canvas is a screen like any other.
 *
 * It does not draw into #screen — it has its own fixed stage underneath, and the
 * route decides whether that stage is on show. What this registration buys is
 * that everything else can say `UI.go('board', { path })` and not know any of
 * that, and that leaving a board flushes it exactly once, here. */
UI.register('board', {
  title: () => Store.name,
  mount(el, params) {
    const path = params.path || Store.path || settings.lastBoard;
    if (!path) {
      // Nothing to open. Say so once, on the library, rather than an empty canvas.
      queueMicrotask(() => { UI.go('boards'); UI.toast('No canvas open yet'); });
      return;
    }
    if (path !== Store.path) { openBoard(path); return; }
    // Coming back to the board that is already loaded. It was not on screen, so
    // nothing has been measured against a real viewport since it left.
    pendingReflow = true;
    Atlas.emit();
    camera.apply();
    Store.setTitle(Store.name);
  },
  unmount() {
    // Same promise as switching boards: what you typed is on disk before the
    // board leaves the screen.
    Atlas.flush();
    if (Present.on) Present.stop();
  },
});

// ---------------------------------------------------------------- geometry

/** Read real sizes back out of the DOM. The browser is the only measurer. */
function measure() {
  measureAll();
  // A mounted card is the authority on its own size; the cache follows it.
  for (const c of Atlas.board.cards) {
    const el = mountedEls.get(c.id);
    if (!el || !el.isConnected) continue;
    c._w = el.offsetWidth;
    c._h = el.offsetHeight;
    const hit = sizeCache.get(c.id);
    if (hit && (hit.w !== c._w || hit.h !== c._h)) { hit.w = c._w; hit.h = c._h; scheduleSizeSave(); }
  }
}

/* An image's height is unknown until it arrives, so a card holding one is first
   measured (and laid out) as if it were text only. When the picture loads the
   card grows over whatever was placed beneath it. Measure again once it has
   loaded, and lay the board out around the real size. */
let imageRelayout = 0;
document.addEventListener('load', e => {
  const img = e.target;
  if (img?.tagName !== 'IMG' || !Atlas.board || !img.closest?.('#viewport')) return;
  if (img.dataset.media) {
    // Its later copies, and its later elements, keep the shape of the first.
    if (img.style.aspectRatio) return;
    if (!shapes.has(img.dataset.media)) shapes.set(img.dataset.media, `${img.naturalWidth} / ${img.naturalHeight}`);
    shapePictures(img.parentNode);
  }
  cancelAnimationFrame(imageRelayout);
  imageRelayout = requestAnimationFrame(() => {
    const before = new Map(Atlas.board.cards.map(c => [c.id, c._h]));
    measure();
    if (!Atlas.board.cards.some(c => before.get(c.id) !== c._h)) return;
    const refit = camera.untouchedSinceFit();
    if (flowOn()) flowLayout(); else reflow();
    positionAll();
    renderArrows();
    // The board grew; if nobody has moved since the opening Fit, fit the real board.
    if (refit) camera.fit();
  });
}, true);

/* Pictures. A browser holds each at its own size however small it is shown, 16 MB for a photo of 2,400 by 1,700, so a
   card's picture is asked for as large as it is seen (`w`, krnl-api's pictures.rs). What is well outside the window
   is held at a quarter of that: enough to be there when the canvas jumps, and made sharp before a pan reaches it. */
const shapes = new Map();        // media name -> its shape, once it has loaded
const asked = new WeakMap();     // an <img> -> the link on its way, or the one that failed
const PICTURE_REST = 120;
let pictureTick = 0, pictureZoom = 0;

const picturesIn = root => root.querySelectorAll('img[data-media]');

/** Give the pictures in a card just built the shape they had, so it measures the same before they are back. */
function shapePictures(root) {
  for (const img of picturesIn(root)) {
    const shape = shapes.get(img.dataset.media);
    if (shape) img.style.aspectRatio = shape;
  }
}

/** Load each picture on the canvas at the size it is seen at. */
function sizePictures() {
  // An export draws the pictures whole (Atlas.picture).
  if (exportWas) return;
  // At 100% a picture is exactly as large as it is seen. From there it goes in steps of about 1.4, never under what is
  // seen, so a zoom does not ask for one at every scale it passes.
  const scale = (devicePixelRatio || 1) * 2 ** (Math.ceil(2 * Math.log2(camera.z) - 0.01) / 2);
  const near = Math.max(innerWidth, innerHeight);
  for (const img of picturesIn(document.getElementById('viewport'))) {
    // Not on the screen, the canvas has no size to go by.
    if (!img.offsetWidth) continue;
    const box = img.getBoundingClientRect();
    const away = Math.max(-box.right, box.left - innerWidth, -box.bottom, box.top - innerHeight);
    const has = Number(img.dataset.w) || 0;
    const seen = Math.max(16, Math.ceil(img.offsetWidth * scale)), least = Math.max(16, Math.ceil(seen / 4));
    // Between near and far a picture stays as it is, so a pan to and fro asks for nothing.
    const fits = away < near ? has >= seen && has <= seen * 2.1 : away < 2 * near ? has >= least : has && has <= least * 2.1;
    if (!fits) loadPicture(img, away < near ? seen : least);
  }
}

/** Swap a picture for one of another size once it is ready to draw. Until then the one it has stays. */
function loadPicture(img, w) {
  const src = Store.mediaSrc(img.dataset.media, w);
  // One that failed is not asked for again until the page sends a new link.
  if (!src || asked.get(img) === src) return;
  asked.set(img, src);
  const next = new Image();
  next.src = src;
  next.decode().then(() => {
    if (asked.get(img) !== src) return;
    asked.delete(img);
    img.src = src;
    img.dataset.w = w;
  }, () => {});
}

/** After the camera moves. A pan asks as it goes, for what is coming into view, and a zoom once, for where it ends. */
function queuePictures() {
  if (pictureTick && camera.z === pictureZoom) return;
  clearTimeout(pictureTick);
  pictureZoom = camera.z;
  pictureTick = setTimeout(() => { pictureTick = 0; if (Atlas.board) sizePictures(); }, PICTURE_REST);
}
addEventListener('resize', queuePictures);

/**
 * Growth pushes down, never sideways, and only cards whose horizontal range
 * overlaps the one that grew.
 *
 * A general "resolve every overlap" pass is what turns a board to chaos: it
 * cascades in ambiguous directions and overrides deliberate placement. This is
 * deterministic, local and reversible, and it never runs after a manual drag,
 * because a drag is intent.
 */
function reflow(force = false) {
  // Only cards that grew push (settleLoose). This pass once separated every overlap after any change, so a card
  // dropped over another on purpose was shoved off it by the next edit (KOB-82). Tidy still separates them all.
  if (!force) { settleLoose(Atlas.board.cards); return; }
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
    const el = mountedEls.get(c.id);
    if (el) { el.style.left = c.x + 'px'; el.style.top = c.y + 'px'; }
  }
}

/* ------------------------------------------------------------------ flow layout
 *
 * Lanes that wrap. An arrow means "then", so following one moves you right, and
 * a fork drops its extra branches into their own lanes underneath. When a chain
 * runs wider than the board wants to be it wraps to a band below and doubles
 * back, so a long argument stays roughly screen-shaped instead of becoming a
 * ribbon you can only read by panning.
 *
 * Two kinds of card:
 *
 *   flowed  — touched by at least one arrow. The layout owns where it sits.
 *   pinned  — touched by none. A loose note, put somewhere on purpose. The
 *             layout never moves it and never lands on top of it; bands slide
 *             down until they are clear.
 *
 * Widths are never changed. A card is as wide as it was; columns are as wide as
 * their widest card.
 */

const FLOW = {
  colGap: 96, laneGap: 46, bandGap: 150,
  // How wide a chain may run before it wraps: about six columns, which is a wide
  // screen and a half. Under this, a board never wraps at all.
  band: 2900,
};

/** Cards an arrow touches. Everything else is furniture. */
function flowedIds() {
  const has = new Set(Atlas.board.cards.map(c => c.id));
  const out = new Set();
  for (const a of Atlas.board.arrows || []) {
    if (has.has(a.from.cardId) && has.has(a.to.cardId)) { out.add(a.from.cardId); out.add(a.to.cardId); }
  }
  return out;
}

/* Loose cards, the ones with no arrows, are furniture: the flow steers round them
   and never moves them. One that grows, as a picture loads or as you write in it,
   would grow over the loose card beneath it, so those, and only those, are pushed
   down. With the layout off every card is furniture, and this runs on all of them
   (reflow). Nothing moves for a
   card that has not grown since the last layout, and nothing moves at all on a
   board where cards may overlap. */
const laidHeight = new WeakMap();
function settleLoose(pinned) {
  // One pixel is not growth: a picture's copy has its shape to within a rounding.
  const grown = pinned.filter(c => laidHeight.has(c) && (c._h || 0) > laidHeight.get(c) + 1);
  if (grown.length && Atlas.board.push !== false) {
    const overlapX = (a, b) => a.x < b.x + (b._w || 0) && a.x + (a._w || 0) > b.x;
    const queue = [...grown];
    for (let guard = 0; queue.length && guard < pinned.length * 4; guard++) {
      const a = queue.shift();
      const floor = a.y + (a._h || 0) + GAP;
      for (const b of pinned) {
        if (b === a || b.y < a.y || b.y >= floor || !overlapX(a, b)) continue;
        b.y = Math.round(floor);
        queue.push(b);
      }
    }
  }
  for (const c of pinned) laidHeight.set(c, c._h || 0);
}

function flowLayout() {
  const cards = Atlas.board.cards;
  const arrows = Atlas.board.arrows || [];
  const flowedSet = flowedIds();
  const flowed = cards.filter(c => flowedSet.has(c.id));
  const pinned = cards.filter(c => !flowedSet.has(c.id));
  settleLoose(pinned);
  if (flowed.length < 2) return false;

  const kids = new Map(flowed.map(c => [c.id, []]));
  const parents = new Map(flowed.map(c => [c.id, []]));
  for (const a of arrows) {
    if (!kids.has(a.from.cardId) || !kids.has(a.to.cardId)) continue;
    kids.get(a.from.cardId).push(a.to.cardId);
    parents.get(a.to.cardId).push(a.from.cardId);
  }

  /* An arrow that closes a loop (A to B and back to A) is left out of the depths.
     Counted, it pushed every card of the loop one column further on each pass, and
     the diagram crept right with every edit. Which arrow closes the loop is decided
     by a walk in card order, so it is the same one every time. */
  const forward = new Map(flowed.map(c => [c.id, []]));
  const state = new Map();
  for (const root of flowed) {
    if (state.has(root.id)) continue;
    state.set(root.id, 1);
    const stack = [[root.id, 0]];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const list = kids.get(top[0]);
      if (top[1] >= list.length) { state.set(top[0], 2); stack.pop(); continue; }
      const k = list[top[1]++];
      if (state.get(k) === 1) continue;            // back to a card still being walked: a loop
      forward.get(top[0]).push(k);
      if (!state.has(k)) { state.set(k, 1); stack.push([k, 0]); }
    }
  }

  // Longest-path depth over the arrows that remain, so an arrow never points backwards.
  const depth = new Map(flowed.map(c => [c.id, 0]));
  for (let pass = 0; pass < flowed.length; pass++) {
    let moved = false;
    for (const [id, list] of forward) {
      for (const k of list) {
        if (depth.get(k) < depth.get(id) + 1) { depth.set(k, depth.get(id) + 1); moved = true; }
      }
    }
    if (!moved) break;
  }

  // No empty column: one would put a gap in front of the cards that follow it.
  const levels = [...new Set(depth.values())].sort((a, b) => a - b);
  for (const [id, d] of depth) depth.set(id, levels.indexOf(d));

  const byId = new Map(flowed.map(c => [c.id, c]));
  const columns = levels.map(() => []);
  for (const c of flowed) columns[depth.get(c.id)].push(c);

  /* Order inside a column: follow the parent's order, keeping the order the
     cards were written in as the tiebreak. One left-to-right pass is enough,
     because by the time a column is reached its parents are already settled.

     A full barycentre relaxation, the textbook way to pull crossing lines
     apart, was tried here and measured worse on a fifty-card board with a
     ten-way fork: no fewer crossings and twelve per cent taller, because
     reordering scatters the cards of one branch instead of keeping them
     together. Branch grouping is doing the work that crossing reduction
     usually has to. */
  const rank = new Map();
  columns.forEach(col => {
    col.forEach((c, i) => { if (!rank.has(c.id)) rank.set(c.id, i); });
    col.sort((p, q) => {
      const pp = rank.get((parents.get(p.id) || [])[0]) ?? -1;
      const qp = rank.get((parents.get(q.id) || [])[0]) ?? -1;
      return pp - qp || rank.get(p.id) - rank.get(q.id);
    });
    col.forEach((c, i) => rank.set(c.id, i));
  });

  const colW = columns.map(col => Math.max(0, ...col.map(c => c._w || DEFAULT_W)));
  /* How wide a band is allowed to get before the next column drops to a new one.
   *
   * A plain width budget, deliberately. This used to try every band count and
   * keep whichever left the whole board closest to 16:9, which sounds right and
   * behaves absurdly: one row of short cards is a very wide, very flat strip —
   * two cards side by side are 11:1 — so stacking them always scored better.
   * A two-card chain wrapped, putting the second card directly underneath the
   * first, and an eight-card chain only 3,700px wide was broken into three.
   *
   * Wrapping exists for exactly one reason: to stop a long chain becoming a
   * ribbon you can only read by panning. So a board that already fits gets one
   * band, always, and nothing wraps until the strip is wider than about two
   * screens. */
  const bandWidth = wrapOn() ? Math.max(FLOW.band, Math.max(...colW, DEFAULT_W)) : Infinity;

  // Break columns into bands on width.
  const rows = [[]];
  let used = 0;
  for (let d = 0; d < columns.length; d++) {
    const w = colW[d];
    if (rows[rows.length - 1].length && used + FLOW.colGap + w > bandWidth) { rows.push([]); used = 0; }
    rows[rows.length - 1].push(d);
    used += (used ? FLOW.colGap : 0) + w;
  }

  /* Anchor to where the diagram already is, so tidying does not fling the board
     off to some absolute origin. Laying out twice in a row changes nothing. */
  const originX = Math.round(Math.min(...flowed.map(c => c.x)));
  const originY = Math.round(Math.min(...flowed.map(c => c.y)));

  const obstacles = pinned.map(c => ({ x0: c.x, y0: c.y, x1: c.x + (c._w || 0), y1: c.y + (c._h || 0) }));
  const place = new Map();

  /* The lowest anything already placed reaches within a span of x, which is how
     far down a new column has to start. Reading the skyline per column rather
     than taking the bottom of the whole previous band is what lets a short
     column tuck up beside a tall one. */
  const skylineUnder = (x0, x1, floor) => {
    let top = floor;
    for (const [id, p] of place) {
      const c = byId.get(id);
      if (p.x < x1 + FLOW.colGap && p.x + (c._w || 0) + FLOW.colGap > x0) {
        top = Math.max(top, p.y + (c._h || 0) + FLOW.bandGap);
      }
    }
    return top;
  };

  rows.forEach((band, bi) => {
    // Alternate direction. Doubling back keeps the join between the end of one
    // band and the start of the next short, and keeps the camera moving in one
    // continuous path rather than leaping back to the left margin.
    const rightToLeft = bi % 2 === 1;
    const widths = band.map(d => colW[d]);
    const bandW = widths.reduce((t, w) => t + w + FLOW.colGap, -FLOW.colGap);

    const xs = [];
    let cursor = 0;
    for (const w of widths) { xs.push(cursor); cursor += w + FLOW.colGap; }
    const colX = band.map((d, i) => originX + (rightToLeft ? bandW - xs[i] - widths[i] : xs[i]));

    /* The floor a band may not rise above. It starts at the top of the board and
       is only pushed down by loose notes in the way, so the skyline is free to
       tuck columns up wherever there is room. */
    let floor = originY;

    // Try the band where it wants to go; if it lands on a loose note, drop it
    // below and try again. The note never moves.
    for (let attempt = 0; attempt < 40; attempt++) {
      const trial = new Map();

      band.forEach((d, i) => {
        /* Each column starts under whatever is actually above it, not under the
           tallest thing in the whole band before it. One wide fork used to hold
           every later column down to its depth, leaving a void beside the short
           columns; now a column slides up into that space. Chains still read
           straight, because a card is never placed above the card it came from —
           the skyline can only push a column down, never lift it past its own
           parent. */
        let cursorY = skylineUnder(colX[i], colX[i] + colW[d], floor);
        for (const c of columns[d]) {
          const first = (parents.get(c.id) || [])[0];
          const anchor = trial.get(first)?.y ?? place.get(first)?.y ?? cursorY;
          const y = Math.round(Math.max(anchor, cursorY));
          trial.set(c.id, { x: Math.round(colX[i]), y });
          cursorY = y + (c._h || 160) + FLOW.laneGap;
        }
      });

      /* Now walk back the other way and sit every card level with the middle of
         what comes after it. Going forwards only, a card can be pushed down to
         make room but never follows its own branches back up, so a ten-way fork
         stayed pinned to the top of its branches and the whole spine leading
         into it stayed at the top of the board, with the emptiness collected
         underneath. Pulling parents down onto their children closes that: it
         cuts the largest empty area on this board by about forty per cent
         against no centring at all, and takes some crossings with it. */
      for (let i = band.length - 2; i >= 0; i--) {
        const d = band[i], nextDepth = band[i + 1];
        for (const c of columns[d]) {
          const branchIds = (kids.get(c.id) || [])
            .filter(k => trial.has(k) && depth.get(k) === nextDepth);
          if (!branchIds.length) continue;
          const top = Math.min(...branchIds.map(k => trial.get(k).y));
          const bot = Math.max(...branchIds.map(k => trial.get(k).y + (byId.get(k)._h || 160)));
          trial.get(c.id).y = Math.round((top + bot) / 2 - (c._h || 160) / 2);
        }
        // Centring can push a card into its own neighbour, so settle the column
        // again afterwards, and never above where the column was allowed to start.
        /* Settle in the column's own order, never in the order centring left
           them in. Branches of a fork that all lead to the same next card get
           centred on it, and centring subtracts half a card's height — so the
           tallest branch floats to the top and the order silently changes.
           Three roles written planner, worker, auditor came out worker first,
           and Present then walked them that way. Centring may move a column,
           never reshuffle it. */
        const top = skylineUnder(colX[i], colX[i] + colW[d], floor);
        let cy = top;
        for (const c of columns[d]) {
          const t = trial.get(c.id);
          t.y = Math.round(Math.max(t.y, cy));
          cy = t.y + (c._h || 160) + FLOW.laneGap;
        }
      }

      const hits = obstacles.some(o => {
        for (const [id, p] of trial) {
          const c = byId.get(id);
          if (p.x < o.x1 + FLOW.colGap / 2 && p.x + (c._w || 0) + FLOW.colGap / 2 > o.x0 &&
              p.y < o.y1 + FLOW.laneGap / 2 && p.y + (c._h || 0) + FLOW.laneGap / 2 > o.y0) return true;
        }
        return false;
      });

      if (!hits || attempt === 39) {
        for (const [id, p] of trial) place.set(id, p);
        return;
      }
      // Clear the lowest note we are sitting on, then retry.
      const lowest = Math.max(...obstacles
        .filter(o => o.y1 > floor)
        .map(o => o.y1), floor);
      floor = lowest + FLOW.laneGap;
    }
  });

  /* Centring can lower every card, the top one included, and the next pass starts
     from the new top: a loop with a branch into it sank further on every edit. Lift
     the diagram back to where it started, unless that would put it on a loose note. */
  const lift = Math.min(...[...place.values()].map(p => p.y)) - originY;
  if (lift > 0 && ![...place].some(([id, p]) => {
    const c = byId.get(id), y = p.y - lift;
    return obstacles.some(o => p.x < o.x1 && p.x + (c._w || 0) > o.x0 && y < o.y1 && y + (c._h || 0) > o.y0);
  })) {
    for (const p of place.values()) p.y -= lift;
  }

  let changed = false;
  for (const [id, p] of place) {
    const c = byId.get(id);
    if (c.x !== p.x || c.y !== p.y) { c.x = p.x; c.y = p.y; changed = true; }
  }
  return changed;
}

/** Is the board holding itself in the flow layout? */
const flowOn = () => Atlas.board?.flow !== false;
/* A drag moves only the cards you picked (KOB-82): cards that slid aside and stayed there were cards nobody moved.
   A board can ask for the old shove with "Dragging pushes cards aside". Growth, as a card fills up, still pushes
   down unless the board said cards may overlap (push: false). */
const dragPushes = () => Atlas.board?.push === true;

/* Whether a long chain wraps to a band below, or just keeps going right.
 *
 * Wrapping suits a board you want to see whole — an establishing shot, or a
 * still. Not wrapping suits one you read as a timeline, where the camera only
 * ever travels one way and the board is allowed to be as wide as the argument
 * is long. */
const wrapOn = () => Atlas.board?.wrap !== false;

/**
 * Place cards that arrived without coordinates.
 *
 * An agent describes cards and how they link; it never computes geometry, because
 * only the browser can measure text and a second estimator is exactly what drifted
 * out of sync in v1. Columns follow the arrow graph and wrap toward a 16:9 shape
 * rather than growing rightward into an unreadable ribbon.
 */
function arrange(ids) {
  const cards = Atlas.board.cards;
  const set = ids ? new Set(ids) : new Set(cards.map(c => c.id));
  const subject = cards.filter(c => set.has(c.id));
  if (!subject.length) return false;

  const children = new Map(cards.map(c => [c.id, []]));
  const indeg = new Map(cards.map(c => [c.id, 0]));
  for (const a of Atlas.board.arrows || []) {
    if (!children.has(a.from.cardId) || !indeg.has(a.to.cardId)) continue;
    children.get(a.from.cardId).push(a.to.cardId);
    indeg.set(a.to.cardId, indeg.get(a.to.cardId) + 1);
  }

  // Longest-path depth, so an arrow always points forward.
  const depth = new Map(cards.map(c => [c.id, 0]));
  const order = cards.map(c => c.id).sort((p, q) => (indeg.get(p) || 0) - (indeg.get(q) || 0));
  for (let pass = 0; pass < cards.length; pass++) {
    let moved = false;
    for (const id of order) {
      for (const kid of children.get(id) || []) {
        if (depth.get(kid) < depth.get(id) + 1) { depth.set(kid, depth.get(id) + 1); moved = true; }
      }
    }
    if (!moved) break;
  }

  const columns = new Map();
  for (const c of subject) {
    const d = depth.get(c.id) || 0;
    if (!columns.has(d)) columns.set(d, []);
    columns.get(d).push(c);
  }

  // Each column is as wide as its widest card, so a wide card never runs into the next column.
  const colGap = 120;
  // Wrap once the strip is wider than it is tall, aiming at a frame-shaped board.
  const perRow = Math.max(1, Math.min(columns.size, Math.ceil(Math.sqrt(columns.size * 1.9))));
  const originX = 60, originY = 60;
  let rowTop = originY, x = originX;
  let rowIndex = 0, rowMaxH = 0;

  for (const key of [...columns.keys()].sort((a, b) => a - b)) {
    const col = rowIndex % perRow;
    if (col === 0 && rowIndex > 0) { rowTop += rowMaxH + 90; rowMaxH = 0; }
    if (col === 0) x = originX;
    const list = columns.get(key);
    let y = rowTop;
    for (const c of list) {
      c.x = Math.round(x);
      c.y = Math.round(y);
      y += (c._h || 180) + GAP;
    }
    x += Math.max(...list.map(c => c._w || DEFAULT_W)) + colGap;
    rowMaxH = Math.max(rowMaxH, y - rowTop);
    rowIndex++;
  }
  return true;
}

/**
 * Push neighbours out of the way of a card being dragged, live.
 *
 * Reflow only runs when something grows, and only downward, because a general
 * resolve pass overrides deliberate placement. This is the opposite case: while
 * you are actively dragging, you have said where the card goes, so everything
 * else yields.
 *
 * The whole layout is recomputed from `baseline` — where every card sat when the
 * drag began — on every frame. That is what makes it feel solid. The result is a
 * pure function of where the lead card is right now, so the same gesture always
 * lands the same way, dragging back brings everything home, and how fast you
 * move the mouse changes nothing.
 *
 * Nudging cards by their current overlap and keeping the result, which is what
 * this did before, accumulates instead: a slow drag and a fast drag over the same
 * path ended somewhere different, shoved cards never came back, and once a card
 * was pushed past the lead's centre the direction test inverted and it oscillated.
 */
function pushNeighbours(lead, baseline, axisLock) {
  const cards = Atlas.board.cards;
  const pad = GAP / 2;
  // One card, or several moved together: those move as one and none of them is shoved.
  const leads = Array.isArray(lead) ? lead : [lead];
  const leadIds = new Set(leads.map(c => c.id));

  // Everything starts the frame where it started the drag, then we solve.
  for (const c of cards) {
    if (leadIds.has(c.id)) continue;
    const p = baseline.get(c.id);
    if (p) { c.x = p.x; c.y = p.y; }
  }

  /* A shoved card shoves the next one, so this runs as a queue rather than a
     fixed number of sweeps. A fixed count silently gives up part way down a long
     line: at six sweeps, dragging into the top of an eight-row column left the
     bottom cards still overlapping, because the shove had further to travel than
     it was allowed to. The cap below only exists so a pathological board cannot
     spin; ordinary boards drain the queue long before reaching it. */
  const moved = new Set();
  const queue = [...leads];
  const cap = cards.length * 8 + 16;
  let pops = 0;

  while (queue.length && pops++ < cap) {
    const a = queue.shift();
    const aw = a._w || 0, ah = a._h || 0;
    for (const b of cards) {
      if (b.id === a.id || leadIds.has(b.id)) continue;
      const bw = b._w || 0, bh = b._h || 0;

      /* Two cards placed closer together than the standard gap were put there on
         purpose, so this keeps whatever clearance they already had rather than
         prising them apart to the full gap. Without that, dragging any card on a
         tightly packed board made the whole thing spring open, and it stayed
         open. The pair is still never allowed to actually overlap. */
      const ap = baseline.get(a.id) || a, bp = baseline.get(b.id) || b;
      const rest = Math.max(ap.x - (bp.x + bw), bp.x - (ap.x + aw),
                            ap.y - (bp.y + bh), bp.y - (ap.y + ah));
      const gap = Math.max(0, Math.min(pad, rest));

      // How far b would have to travel each way to be clear of a. Measuring the
      // escape rather than the width of the overlap matters once a card is
      // dragged far enough to cover a neighbour outright: the overlap is then
      // narrower than the distance needed to get out, so shifting by it leaves
      // the two still on top of each other, every frame, for the rest of the
      // drag. That is the overlapping that would not go away.
      const exR = (a.x + aw + gap) - b.x;
      const exL = (b.x + bw) - (a.x - gap);
      const exD = (a.y + ah + gap) - b.y;
      const exU = (b.y + bh) - (a.y - gap);
      if (exR <= 0 || exL <= 0 || exD <= 0 || exU <= 0) continue;   // already clear

      // Axis and direction are settled at first contact and held until the card
      // is clear. Recomputed every frame they invert the moment the lead passes
      // the card's centre, and it gets hauled back through the card pushing it.
      // Fixing them on contact is also what makes this read as shoving things
      // along ahead of you rather than cards deciding for themselves.
      const ex = Math.min(exR, exL), ey = Math.min(exD, exU);
      const shortestWayOut = () => ex < ey
        ? { axis: 'x', sign: exR <= exL ? 1 : -1 }
        : { axis: 'y', sign: exD <= exU ? 1 : -1 };

      let lock = axisLock.get(b.id);
      if (!lock) axisLock.set(b.id, lock = shortestWayOut());
      else {
        // The hold is what stops a card flip-flopping as ex and ey cross, but
        // it is not absolute: once the other way out is less than half as far,
        // clinging to the original axis would fling the card across the board
        // to escape an overlap it could step out of.
        const held  = lock.axis === 'x' ? ex : ey;
        const other = lock.axis === 'x' ? ey : ex;
        if (other * 2 < held) axisLock.set(b.id, lock = shortestWayOut());
      }

      if (lock.axis === 'x') b.x = Math.round(b.x + (lock.sign > 0 ? exR : -exL));
      else                   b.y = Math.round(b.y + (lock.sign > 0 ? exD : -exU));

      // Re-queued every time it actually moves, because a card already shoved
      // once can be caught again by whatever it shoved into.
      moved.add(b.id);
      queue.push(b);
    }
  }

  // A card that is clear again forgets its lock, so a later approach from a
  // different side is free to choose afresh.
  for (const id of [...axisLock.keys()]) if (!moved.has(id)) axisLock.delete(id);
  return moved;
}

/** Cards written by an agent arrive with no position. Give them one. */
function placeUnpositioned() {
  const need = Atlas.board.cards.filter(c => c.x == null || c.y == null);
  if (!need.length) return false;
  const fresh = new Set(need.map(c => c.id));
  for (const c of need) { c.x = c.x ?? 0; c.y = c.y ?? 0; }
  measure();

  // Agent-written cards arrive with no coordinates at all, so this is the first
  // and often only layout the board ever gets. It has to be the same one the
  // Tidy button gives, or a board looks different depending on who built it.
  if (!flowOn()) {
    // A board of new cards gets the Tidy layout. New cards on a board someone has
    // already arranged are laid out among themselves and set below it: the cards
    // that were there stay exactly where they were put.
    const settled = Atlas.board.cards.filter(c => !fresh.has(c.id));
    if (!settled.length) { arrange(null); return true; }
    arrange([...fresh]);
    const dx = Math.min(...settled.map(c => c.x)) - Math.min(...need.map(c => c.x));
    const dy = Math.max(...settled.map(c => c.y + (c._h || 0))) + 120 - Math.min(...need.map(c => c.y));
    for (const c of need) { c.x = Math.round(c.x + dx); c.y = Math.round(c.y + dy); }
    return true;
  }

  /* Loose cards get a position before the flow runs. The rule that a card with
     no arrows is furniture, never to be moved, is about respecting where you put
     something — and a card that has never been placed has no such position to
     respect. Left as furniture at the origin, every loose note an agent wrote
     landed in the same spot, stacked on top of the others. They go in a margin
     to the left of the diagram, and are furniture from then on. */
  const flowed = flowedIds();
  const loose = need.filter(c => !flowed.has(c.id));
  if (loose.length) {
    const settled = Atlas.board.cards.filter(c => !fresh.has(c.id));
    const leftEdge = settled.length ? Math.min(...settled.map(c => c.x)) : 0;
    const topEdge  = settled.length ? Math.min(...settled.map(c => c.y)) : 0;
    const widest = Math.max(DEFAULT_W, ...loose.map(c => c._w || DEFAULT_W));
    let y = topEdge;
    for (const c of loose) {
      c.x = Math.round(leftEdge - widest - FLOW.colGap * 2);
      c.y = Math.round(y);
      y += (c._h || 160) + FLOW.laneGap;
    }
  }
  flowLayout();
  return true;
}

/* The next card in a direction.
 *
 * Scored on distance with a strong bias along the axis you asked for, so a card
 * slightly off to the side is still reachable but the one straight ahead wins.
 * Anything behind you does not count. With nothing selected, start from whatever
 * is nearest the middle of the screen. */
function nearestCard(from, dir) {
  const cards = Atlas.board.cards;
  if (!cards.length) return null;
  const mid = c => ({ x: c.x + (c._w || DEFAULT_W) / 2, y: c.y + (c._h || 160) / 2 });
  if (!from) {
    const at = camera.toBoard(innerWidth / 2, innerHeight / 2);
    return cards.reduce((best, c) => {
      const m = mid(c), d = (m.x - at.x) ** 2 + (m.y - at.y) ** 2;
      return !best || d < best.d ? { c, d } : best;
    }, null)?.c ?? null;
  }
  const a = mid(from);
  const along = { left: -1, right: 1, up: 0, down: 0 }[dir];
  const vert = dir === 'up' || dir === 'down';
  const sign = vert ? (dir === 'down' ? 1 : -1) : along;

  let best = null;
  for (const c of cards) {
    if (c.id === from.id) continue;
    const m = mid(c);
    const forward = vert ? (m.y - a.y) * sign : (m.x - a.x) * sign;
    if (forward <= 1) continue;                       // behind, or level with us
    const sideways = Math.abs(vert ? m.x - a.x : m.y - a.y);
    const score = forward + sideways * 2.2;
    if (!best || score < best.score) best = { c, score };
  }
  return best?.c ?? null;
}

/* Cards land where they are dropped, always (KOB-81). With the layout on, a connected card's place is the layout's,
   so it once jumped back on release, after the drag had looked allowed. Now dropping a connected card turns the
   layout off in the same undo step: the board stays as the layout left it, the card stays where it was dropped,
   and nothing else moves. A loose card is the layout's furniture, so it moves with the layout left on. */
function dropCards(moves, label) {
  const release = flowOn() && moves.some(m => flowedIds().has(m.cardId));
  if (!release) {
    Atlas.apply({ type: 'moveCards', moves }, { reflow: flowOn(), label });
    return;
  }
  Atlas.apply({ type: 'batch', ops: [{ type: 'setBoard', patch: { flow: false } }, { type: 'moveCards', moves }] },
              { reflow: false, label });
  flash('Layout is off, so cards stay where you put them. Turn it on to arrange them along the arrows again.');
}

/** Lay the board out once, by hand. */
/* Tidy is one undo step that puts every card back. The layout runs on the board as
   it stands, the cards are put back, and the moves it made go through apply as one
   moveCards, so undo has the old places to return to. Turning the layout on rides
   in the same step (`flow`). */
function tidy(flow = false) {
  measure();
  const cards = Atlas.board.cards;
  const before = new Map(cards.map(c => [c.id, { x: c.x, y: c.y }]));
  const wasFlow = Atlas.board.flow;
  if (flow) Atlas.board.flow = true;
  const did = flowLayout();
  reflow(true);                 // loose notes still must not sit on each other
  Atlas.board.flow = wasFlow;
  const moves = cards
    .filter(c => before.get(c.id).x !== c.x || before.get(c.id).y !== c.y)
    .map(c => ({ cardId: c.id, x: c.x, y: c.y }));
  for (const c of cards) Object.assign(c, before.get(c.id));
  const ops = [...(flow ? [{ type: 'setBoard', patch: { flow: true } }] : []),
               ...(moves.length ? [{ type: 'moveCards', moves }] : [])];
  if (ops.length) {
    Atlas.apply(ops.length === 1 ? ops[0] : { type: 'batch', ops },
                { label: flow ? 'Layout on' : 'Tidy board', reflow: false });
  }
  positionAll();
  camera.fit();
  const loose = Atlas.board.cards.length - flowedIds().size;
  flash(did || loose
    ? `Tidied${loose ? `. ${loose} loose ${loose === 1 ? 'note' : 'notes'} left where ${loose === 1 ? 'it is' : 'they are'}` : ''}`
    : 'Nothing to tidy yet. Connect some cards with arrows first.');
}

// ---------------------------------------------------------------- render

/* Escapes `"` too: templates put esc() output inside attributes (a link's URL,
   a board's name and path), and a pasted or agent-written value is untrusted. */
/* Board content is untrusted in every viewer's session (see safety.js). These two are
   the same escaping; every interpolation below goes through one of them, or through
   Safe.url / Safe.image / Safe.token for values with a narrower shape. */
const esc = Safe.text;
/** For values going inside a double-quoted HTML attribute. */
const attrEsc = Safe.attr;

/* `editable` is the card's, not the component's. Text on an unselected card is
   not editable at all, so the pointer stays an arrow, the first click lands on
   the card rather than dropping a caret into a sentence, and the card can be
   dragged by its writing like any other part of it. Select it and the words
   become words again. The order was always the intent — the panel has said
   "click a card, then click again inside it" from the start — but permanently
   editable text meant the very first click skipped the card entirely. */
function componentHTML(k, selected, selectedId, editable = false, held = false) {
  const size = isTextKind(k.kind) ? textSize(k) : 'm';
  const cls = ['cmp', Safe.token(k.kind, 'unknown'), size === 'm' ? '' : 'sz-' + size, selected ? 'selcmp' : ''].filter(Boolean).join(' ');
  const attr = `class="${cls}" data-k="${attrEsc(k.id)}"`;
  const ce = editable ? 'contenteditable' : '';
  // Only a selected card shows these. On every part of every card they were most of what a canvas held.
  const grip = !held ? '' : `<span class="grip">
      <button class="draghandle" data-dragcmp="${attrEsc(k.id)}" data-tip="Drag to move" aria-label="Drag to move">⠿</button>
      <button data-act="rm" data-tip="Remove" aria-label="Remove">✕</button></span>`;

  switch (k.kind) {
    case 'title': case 'headline': case 'text': case 'quote': case 'code':
      return `<div ${attr}><span ${ce} data-edit="text">${markable(k, 'text') ? markedHTML(k) : esc(k.text)}</span>${grip}</div>`;
    case 'bullets':
      return `<div ${attr}><ul>${k.items.map((it, i) =>
        `<li><span ${ce} data-edit="items.${i}">${esc(it)}</span></li>`).join('')}</ul>${grip}</div>`;
    case 'checklist': {
      const done = k.done || [];
      return `<div ${attr}><ul>${k.items.map((it, i) => `
        <li class="${done[i] ? 'ticked' : ''}">
          <button class="tick" data-tick="${attrEsc(k.id)}.${i}"
                  role="checkbox" aria-checked="${done[i] ? 'true' : 'false'}"
                  aria-label="${done[i] ? 'Untick' : 'Tick'} ${attrEsc(it)}">${done[i] ? '✓' : ''}</button>
          <span ${ce} data-edit="items.${i}">${esc(it)}</span>
        </li>`).join('')}</ul>${grip}</div>`;
    }
    case 'image': {
      // Which picture, not where it is: its link changes every few minutes, and its size with the zoom (sizePictures).
      const src = Store.mediaSrc(k.media);
      return `<div ${attr}>${src
        ? src.startsWith('data:') ? `<img src="${attrEsc(src)}" alt="">` : `<img data-media="${attrEsc(k.media)}" alt="">`
        : `<button class="ph" data-pickimage="${attrEsc(k.id)}"><span>Click to choose an image</span><em>or paste, or drop one on the canvas</em></button>`}${grip}</div>`;
    }
    case 'divider':
      return `<div ${attr}>${grip}</div>`;
    case 'link': {
      const url = Safe.url(k.url);
      // A link with no address yet asks for one, right where the preview will go.
      if (!url) return `<div ${attr}><input class="urlin" type="url" inputmode="url" data-linkurl="${attrEsc(k.id)}"
        placeholder="Paste a link, then press Enter" aria-label="Link address" ${editable ? '' : 'disabled'}>${grip}</div>`;
      return `<div ${attr}>
        ${Safe.image(k.image) ? `<img class="linkimage" src="${attrEsc(Safe.image(k.image))}" alt="">` : ''}
        <div class="fav"></div>
        <div class="linkbody"><b>${esc(k.title)}</b>${k.description ? `<em>${esc(String(k.description).slice(0, 120))}</em>` : ''}<span>${esc(k.host)}</span></div>
        ${url ? `<a class="openlink" href="${attrEsc(url)}" target="_blank" rel="noopener noreferrer" data-tip="Open ${attrEsc(k.host || url)}" aria-label="Open ${attrEsc(k.title || k.host || url)}">↗</a>` : ''}
        ${grip}</div>`;
    }
    case 'board': {
      const target = k.boardId ? UI.lib.index.find(b => b.id === k.boardId) : null;
      const name = !k.boardId && k.boardName === 'Pick a board' ? 'Pick a canvas' : k.boardName;
      return `<div ${attr} data-goboard="${esc(k.boardId || '')}">
        <div class="boardchip">
          <span class="bicon">▦</span>
          <span><b>${esc(target?.name || name || 'Missing canvas')}</b>
          <span>${target ? 'canvas in your library' : 'not found, it may have been archived'}</span></span>
        </div>${grip}</div>`;
    }
    case 'widget': {
      const src = k.file ? Store.fileSrc('widgets/' + k.file) : null;
      return `<div ${attr}>${src
        ? `<iframe class="widget" style="height:${Number(k.height) || 260}px" sandbox="allow-scripts" src="${esc(src)}"></iframe>`
        : '<div class="ph widgetph">HTML widget, no file yet</div>'}${grip}</div>`;
    }
    case 'toggle':
      return `<div ${attr.replace('class="cmp', `class="cmp${openState(k) ? ' open' : ''}`)}>
        <div class="thead"><button class="tchev" data-toggle="${attrEsc(k.id)}">▶</button><span ${ce} data-edit="text">${esc(k.text)}</span></div>
        <div class="tbody"><div class="tinner">
          ${(k.children || []).map(child => componentHTML(child, selectedId === child.id, selectedId, editable, held)).join('')
            || `<button class="tempty" data-fill="${attrEsc(k.id)}">Nothing inside yet. Click to write.</button>`}
        </div></div>${grip}</div>`;
    case 'accordion':
      return `<div ${attr.replace('class="cmp', `class="cmp${openState(k) ? ' open' : ''}`)}>
        <div class="head" data-acc="${attrEsc(k.id)}"><span class="chev">▶</span><span ${ce} data-edit="text">${esc(k.text)}</span></div>
        <div class="body"><div><p ${ce} data-edit="body">${esc(k.body)}</p></div></div>${grip}</div>`;
    default: return '';
  }
}

/** A picture or a title can still be made out far out, so a card holding one is drawn whole there. */
const showsFar = (c) => allCmps(c).some(({ cmp }) => cmp.kind === 'image' || cmp.kind === 'title' || (cmp.kind === 'link' && cmp.image))
  || c.children.some(showsFar);

/* Every state is designed. A card no clean-up foresaw (a value the drawing cannot read) is drawn as a
   quiet placeholder where it stands, and every other card draws as normal. The placeholder is still the
   card: it can be selected, moved and deleted, and its data is kept as it is. */
function cardMarkup(c, nested = false, placed = !nested, held = false) {
  try { return cardHTML(c, nested, placed, held); }
  catch (err) {
    console.warn('A card could not be drawn', err);
    const style = [placed ? `left:${place(c?.x)}px` : '', placed ? `top:${place(c?.y)}px` : ''].filter(Boolean).join(';');
    const id = typeof c?.id === 'string' ? c.id : '';
    return `<div class="card bg bd unshown" data-c="${attrEsc(id)}" style="${attrEsc(style)}">`
      + '<div class="unshown-note">This card could not be shown</div></div>';
  }
}
/** A card's size key, or none for a card the drawing cannot read: it is measured every time. */
function sizeKeyOf(c) {
  try { return sizeKey(c); } catch { return null; }
}

/** `held`: a card this one is inside is selected. */
function cardHTML(c, nested = false, placed = !nested, held = false) {
  const chrome = c.chrome.background || c.chrome.border;
  const shape = shapeOf(c);
  const cls = ['card',
    c.chrome.background ? 'bg' : '', c.chrome.border ? 'bd' : '',
    chrome ? '' : 'bare',
    shape ? `shape shape-${shape}` : '',
    Atlas.sel.cardId === c.id ? 'sel' : '',
    Atlas.picked.has(c.id) ? 'picked' : '',
    c.height.mode === 'fixed' ? 'hfixed' : '',
    !nested && showsFar(c) ? 'showsfar' : '',
  ].filter(Boolean).join(' ');

  const style = [
    placed ? `left:${place(c.x)}px` : '', placed ? `top:${place(c.y)}px` : '',
    `--fill:var(${fillVar(c.chrome.fill)})`,
    c.width.mode === 'fixed' ? `width:${place(c.width.value)}px` : 'width:max-content;max-width:760px',
    c.height.mode === 'fixed' ? `height:${place(c.height.value)}px` : '',
  ].filter(Boolean).join(';');

  const selected = Atlas.sel.cardId === c.id;
  held ||= selected;
  const kids = c.children.length ? `<div class="kids">${c.children.map(k => cardMarkup(k, true, false, held)).join('')}</div>` : '';
  const adder = !selected ? '' : `<div class="adder">
      <button data-add="text">+ Text</button>
      <button data-add="title">+ Title</button>
      <button data-add="headline">+ Headline</button>
      <button data-add="bullets">+ List</button>
      <button data-add="checklist">+ Checklist</button>
      <button data-add="image">+ Image</button>
      <button data-add="code">+ Code</button>
      <button data-add="divider">+ Divider</button>
      <button data-add="toggle">+ Toggle</button>
    </div>`;
  const handles = selected && !nested
    ? `<div class="rz e" data-rz="e"></div><div class="rz s" data-rz="s"></div><div class="rz se" data-rz="se"></div>` +
      ['n', 'e', 's', 'w'].map(d => `<div class="dot ${d}" data-dot="${d}" data-tip="Drag to connect"></div>`).join('')
    : '';

  // An ellipse or a diamond is drawn behind the card's words; a rectangle is the card's own box.
  const outline = shape === 'ellipse' ? '<ellipse cx="50" cy="50" rx="49.5" ry="49.5"/>'
    : shape === 'diamond' ? '<path d="M50 .5 99.5 50 50 99.5 .5 50Z"/>' : '';
  return `<div class="${cls}" data-c="${attrEsc(c.id)}" style="${attrEsc(style)}">
    ${outline ? `<svg class="shapebg" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true">${outline}</svg>` : ''}
    ${c.height.mode === 'fixed' ? '<div class="cbody">' : ''}${c.components.map(k =>
      componentHTML(k, selected && Atlas.sel.cmpId === k.id, selected ? Atlas.sel.cmpId : null, selected && !window.READONLY, held)).join('')}
    ${kids}${c.height.mode === 'fixed' ? '</div>' : ''}${adder}${handles}
  </div>`;
}

/* ---------------------------------------------------------------- virtualisation
 *
 * Only cards near the viewport exist as DOM. A 2,000-card board held every one
 * live, which cost 254MB; RAM is the one resource worth spending effort on here.
 *
 * Everything else still needs to know how big every card is — reflow, arrow
 * routing and fit all work off the model — so sizes are measured once, in
 * chunks, and cached against the card's content. Nothing above this layer can
 * tell the difference.
 */

/* Virtualisation only earns its keep on a board big enough to need it. Below
   this, every card is mounted and the camera does no DOM work at all, which is
   the behaviour that was working. Memory was never the bottleneck at this size:
   a 200-card board measured 120MB either way. */
const VIRTUALISE_ABOVE = 400;
const MOUNT_MARGIN = 1400;     // mount this far outside the viewport
const KEEP_MARGIN = 2600;      // and do not unmount until this far out

const virtualising = () => Atlas.board && Atlas.board.cards.length > VIRTUALISE_ABOVE;
const sizeCache = new Map();   // cardId -> { key, w, h }
const mountedEls = new Map();  // cardId -> element

/* A card's element is found by its data-c attribute inside #viewport. No element on the board takes its id
   from the board, so the page's own element ids (#hint, #side) and named globals (window.READONLY) are
   always the page's. */
const cardElement = id => document.querySelector(`#viewport [data-c="${CSS.escape(String(id))}"]`);
let pinned = new Set();   // cards that must stay mounted regardless of the camera

/** Bump when a stylesheet change moves how big a card measures. */
const LOOK = 'krnl-1';

/** What a card's measured size depends on. */
function sizeKey(c) {
  const own = x => [x.width, x.height, x.chrome.background, x.chrome.border, x.chrome.shape,
                    // Everything a part shows: an accordion's body and a link's preview grow it too.
                    allCmps(x).map(({ cmp }) => [cmp.kind, cmp.text, cmp.items, cmp.done, cmp.open,
                                                 textSize(cmp), cmp.height, cmp.body, cmp.url, cmp.title,
                                                 cmp.description, cmp.image, cmp.boardId]),
                    // A card renders its nested children inside itself, so its height
                    // depends on them. Leaving them out left the cache handing back a
                    // stale size forever, and a card with a wrong size is invisible to
                    // the push system.
                    (x.children || []).map(own)];
  // The look's version: a size measured under an older stylesheet does not count.
  return JSON.stringify([own(c), LOOK]);
}

/* The size cache is derived and disposable, but rebuilding it means laying out
   every card on the board, which on 2,000 cards costs three seconds and leaves
   the renderer holding memory it does not need. So it is written beside the
   board and read back on open. Delete the file and nothing is lost. */
let sizesDirty = false;
let sizesTimer = null;

async function loadSizes() {
  sizeCache.clear();
  boardChanged();
  try {
    const raw = await Store.readSidecar('sizes.json');
    if (!raw) return;
    for (const [id, v] of Object.entries(JSON.parse(raw))) {
      if (v && typeof v === 'object') sizeCache.set(id, { ...v, w: place(v.w), h: place(v.h) });
    }
    boardChanged();
  } catch {}
}

function scheduleSizeSave() {
  sizesDirty = true;
  clearTimeout(sizesTimer);
  sizesTimer = setTimeout(saveSizes, 1500);
}

function saveSizes() {
  if (!sizesDirty || !Atlas.board) return;
  sizesDirty = false;
  const live = new Set(Atlas.board.cards.map(c => c.id));
  const out = {};
  for (const [id, v] of sizeCache) if (live.has(id)) out[id] = v;
  Store.writeSidecar('sizes.json', JSON.stringify(out));
}

// Left within the wait, the board was measured again on its next open: every card laid out twice (KOB-83).
addEventListener('pagehide', () => { clearTimeout(sizesTimer); saveSizes(); });

/* The markup each mounted card was last built from, without its position.
   A redraw used to throw away every card and build them all again, so clicking
   one card to select it rebuilt the whole board. Now a card whose markup has not
   changed keeps its element and only moves; the ones that changed (the card that
   was edited, the one losing the selection and the one gaining it) are rebuilt. */
const mountedHtml = new Map();

function mountCard(c, vp) {
  const html = cardMarkup(c, false, false);
  let el = mountedEls.get(c.id);
  if (!el || !el.isConnected || mountedHtml.get(c.id) !== html) {
    const tmp = document.createElement('div');
    tmp.innerHTML = html;
    const fresh = tmp.firstElementChild;
    // A picture the card had is kept as it is, loaded.
    for (const img of picturesIn(fresh)) {
      const was = el && [...picturesIn(el)].find(x => x.dataset.media === img.dataset.media);
      if (was) img.replaceWith(was);
    }
    shapePictures(fresh);
    if (camera.far) fresh.classList.add('far');
    farQueue.delete(c.id);
    if (el && el.isConnected) el.replaceWith(fresh);
    else vp.appendChild(fresh);
    el = fresh;
    mountedEls.set(c.id, el);
    mountedHtml.set(c.id, html);
  }
  el.style.left = c.x + 'px';
  el.style.top = c.y + 'px';
  // Far out the card's contents are not laid out, so its box takes the size it was measured at.
  if (c._w) el.style.setProperty('--cw', c._w + 'px');
  if (c._h) el.style.setProperty('--ch', c._h + 'px');
  return el;
}

function unmountCard(id) {
  const el = mountedEls.get(id);
  mountedHtml.delete(id);
  if (!el) return;
  el.remove();
  mountedEls.delete(id);
}

/** Cards later in the board draw on top: keep the DOM in the board's order. */
function orderMounted(vp) {
  let prev = vp.querySelector(':scope > #wires');
  for (const c of Atlas.board.cards) {
    const el = mountedEls.get(c.id);
    if (!el) continue;
    if (prev ? prev.nextElementSibling !== el : vp.firstElementChild !== el) {
      if (prev) prev.after(el); else vp.prepend(el);
    }
    prev = el;
  }
}

/** Cards whose rectangle falls within a margin of the viewport. */
function cardsNear(margin) {
  if (!virtualising()) return new Set(Atlas.board.cards.map(c => c.id));
  const m = margin / camera.z;
  const x0 = (0 - camera.x) / camera.z - m, y0 = (0 - camera.y) / camera.z - m;
  const x1 = (innerWidth - camera.x) / camera.z + m, y1 = (innerHeight - camera.y) / camera.z + m;
  const out = new Set();
  for (const c of Atlas.board.cards) {
    const w = c._w || 380, h = c._h || 160;
    if (c.x < x1 && c.x + w > x0 && c.y < y1 && c.y + h > y0) out.add(c.id);
  }
  return out;
}

/* Every change to a board goes through OPS, or a resize in flight (`boardChanged`). Counting
   them lets measureAll skip working out two thousand size keys again when a click only
   moved the selection (KOB-80). */
let boardChanges = 0, measuredAt = null;
const boardChanged = () => { boardChanges++; };
for (const [type, run] of Object.entries(OPS)) OPS[type] = (A, op) => { boardChanged(); return run(A, op); };

/** Sizes for every card, measured in chunks so peak memory stays flat. */
function measureAll() {
  if (measuredAt && measuredAt.board === Atlas.board && measuredAt.changes === boardChanges) return;
  measuredAt = { board: Atlas.board, changes: boardChanges };
  const vp = document.getElementById('viewport');
  const todo = [];
  for (const c of Atlas.board.cards) {
    const key = sizeKeyOf(c);
    const hit = sizeCache.get(c.id);
    if (key && hit && hit.key === key) { c._w = hit.w; c._h = hit.h; continue; }
    todo.push({ c, key });
  }
  if (!todo.length) return;

  const scratch = document.createElement('div');
  scratch.style.cssText = 'position:absolute;left:0;top:0;visibility:hidden;pointer-events:none';
  vp.appendChild(scratch);
  for (let i = 0; i < todo.length; i += 150) {
    const batch = todo.slice(i, i + 150);
    scratch.innerHTML = batch.map(({ c }) => cardMarkup(c)).join('');
    shapePictures(scratch);
    const els = scratch.children;
    for (let j = 0; j < batch.length; j++) {
      const { c, key } = batch[j], el = els[j];
      c._w = el.offsetWidth; c._h = el.offsetHeight;
      if (key) sizeCache.set(c.id, { key, w: c._w, h: c._h });
    }
  }
  scratch.remove();
  scheduleSizeSave();
}

/** Bring the DOM in line with what is actually on screen. A camera move only
    mounts what came into view; a redraw (`refresh`) also rebuilds cards whose
    markup changed. */
function syncMounted(refresh = false) {
  const vp = document.getElementById('viewport');
  if (!vp) return;
  const need = cardsNear(MOUNT_MARGIN);
  const keep = cardsNear(KEEP_MARGIN);
  // The card being edited or selected stays put wherever the camera goes.
  // A card inside another is drawn by the one holding it, so that is the one to keep.
  const held = Atlas.sel.cardId && rootCardId(Atlas.sel.cardId);
  if (held) { need.add(held); keep.add(held); }
  for (const id of pinned) { need.add(id); keep.add(id); }

  for (const id of [...mountedEls.keys()]) if (!keep.has(id)) unmountCard(id);
  let added = false;
  for (const id of refresh ? keep : need) {
    if (!refresh && mountedEls.has(id)) continue;
    // A refresh rebuilds what is already mounted, and mounts only what is near.
    if (refresh && !mountedEls.has(id) && !need.has(id)) continue;
    const c = Atlas.card(id);
    if (!c) continue;
    if (!mountedEls.has(id)) added = true;
    mountCard(c, vp);
  }
  if (added || refresh) { orderMounted(vp); sizePictures(); }
}

let renderSeq = 0;

/* A redraw can start another one from inside itself: replacing the card whose text
   has the caret blurs it, the blur saves the text, and saving redraws. The inner one
   would rebuild the very element the outer one is in the middle of replacing, so it
   waits and runs once the outer one is done. */
let rendering = false, renderAgain = false;
const ARROW_LABEL_MAX = 200;

/** Give an arrow a label, or take it off. The arrow is put back where it was, with its id, so it stays selected
 *  and one undo takes the label off again. */
function setArrowLabel(arrowId, raw) {
  const list = Atlas.board.arrows || [];
  const index = list.findIndex(a => a.id === arrowId);
  if (index < 0) return;
  const a = list[index];
  const label = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, ARROW_LABEL_MAX);
  if (label === (a.label || '')) return;
  const arrow = JSON.parse(JSON.stringify(a));
  if (label) arrow.label = label; else delete arrow.label;
  Atlas.apply({ type: 'batch', ops: [{ type: 'deleteArrow', arrowId }, { type: 'createArrow', index, arrow }] },
    { label: label ? 'Label arrow' : 'Remove arrow label', reflow: false });
  Atlas.sel = { cardId: null, cmpId: null, arrowId };
  Atlas.emit();
}

/** Undo and Redo on the view bar, one click from the canvas (KOB-95), enabled as the history allows. */
function paintUndo() {
  const u = document.querySelector('#status [data-act="undo"]'), r = document.querySelector('#status [data-act="redo"]');
  if (u) u.disabled = !Atlas.log.some(x => !x.theirs);
  if (r) r.disabled = !Atlas.redoStack.length;
}

/* Connecting from the keyboard (KOB-98). C, or "Connect to another card" on the bar
   over a selected card, starts it from that card. The arrow keys pick the card to
   connect to, Enter or a click on a card draws the arrow, and Escape stops. Both
   cards stay outlined the whole time. */
let connecting = null;   // { from, to }: card ids on the board itself

function startConnecting() {
  if (window.READONLY) { flash('View only: you cannot change this canvas'); return; }
  const from = Atlas.sc && Atlas.card(rootCardId(Atlas.sc.id));
  if (!from) { flash('Select the card to connect from first'); return; }
  commitEdit();
  // Pressed from a focused button, the arrow keys would stay the button's.
  if (document.activeElement?.closest?.('button')) document.activeElement.blur();
  const to = ['right', 'down', 'left', 'up'].map(d => nearestCard(from, d)).find(Boolean);
  if (!to) { flash('There is no other card to connect to'); return; }
  connecting = { from: from.id, to: to.id };
  Atlas.select(from.id, null);
  camera.reveal(to);
  paintConnecting();
}

/** Move the card to connect to, one card that way, never onto the card it starts from. */
function stepConnecting(dir) {
  let next = nearestCard(Atlas.card(connecting.to), dir);
  if (next?.id === connecting.from) next = nearestCard(next, dir);
  if (!next) return;
  connecting.to = next.id;
  camera.reveal(next);
  paintConnecting();
}

function finishConnecting(toId = connecting?.to) {
  const c = connecting;
  stopConnecting();
  if (!c || !toId || toId === c.from) return;
  const joined = (Atlas.board.arrows || []).some(a =>
    (a.from.cardId === c.from && a.to.cardId === toId) || (a.from.cardId === toId && a.to.cardId === c.from));
  if (joined) { flash('Those cards are connected already'); return; }
  Atlas.apply({ type: 'createArrow', arrow: { id: nid('a'), from: { cardId: c.from }, to: { cardId: toId } } }, { label: 'Connect cards' });
  flash('Connected');
}

function stopConnecting() {
  if (!connecting) return;
  connecting = null;
  paintConnecting();
}

function paintConnecting() {
  document.querySelectorAll('.connect-from, .connect-to').forEach(el => el.classList.remove('connect-from', 'connect-to'));
  const hint = document.getElementById('hint');
  if (!connecting) { hint.classList.remove('on', 'sticky'); return; }
  mountedEls.get(connecting.from)?.classList.add('connect-from');
  mountedEls.get(connecting.to)?.classList.add('connect-to');
  clearTimeout(flash._t);
  hint.textContent = 'Connect to: pick a card with the arrow keys, then Enter. Esc stops.';
  hint.classList.add('on', 'sticky');
}

function render() {
  if (rendering) { renderAgain = true; return; }
  rendering = true;
  try { draw(); } finally { rendering = false; }
  if (renderAgain) { renderAgain = false; render(); }
}

/* How many cards the board holds, told to the page whenever it changes: an empty board shows
   the page's own "Double-click to add a card" over the canvas (BoardPage.tsx). */
let toldCount = -1;
function tellCount() {
  const n = Atlas.board?.cards?.length ?? 0;
  if (n === toldCount || !window.Bridge) return;
  toldCount = n;
  Bridge.tell('cards', n);
}

function draw() {
  /* Nothing to draw with no board, and nothing worth drawing while another
     screen is in front: the stage is `display:none` then, so every card measures
     zero and the size cache would fill up with rubbish. Coming back to a board
     re-renders it. */
  if (!Atlas.board || document.body.dataset.route !== 'board') return;
  renderSeq++;
  const vp = document.getElementById('viewport');
  const caret = editingCaret();   // the card being typed in may be rebuilt below
  if (!vp.querySelector(':scope > #wires')) vp.insertAdjacentHTML('afterbegin', '<svg id="wires"></svg>');
  measureAll();
  syncMounted(true);
  if (placeUnpositioned()) { positionAll(); measure(); save(); }
  if (pendingReflow) {
    pendingReflow = false;
    // With the flow on, the layout is the board's shape and it is reasserted
    // after every change. With it off, all that is left is stopping growth from
    // running a card into the one below it.
    if (flowOn()) flowLayout(); else reflow();
    positionAll();
  }
  markClipped();
  Overview.schedule();
  // The layout switch lives in the status bar, so it has to say which way it is.
  const fb = document.getElementById('flowBtn');
  if (fb) {
    fb.classList.toggle('on', flowOn());
    fb.textContent = flowOn() ? 'Layout on' : 'Layout off';
    fb.dataset.tip = (flowOn()
      ? 'Connected cards are held in the layout. Click to place them freely.'
      : 'Place cards freely. Click to lay them out along the arrows.') + ` (${shortcutFor('toggleFlow')})`;
  }
  renderArrows();
  drawSidebar();
  tellCount();
  restoreCaret(caret);
  if (connecting) {
    if (!Atlas.card(connecting.from) || !Atlas.card(connecting.to)) stopConnecting(); else paintConnecting();
  }
  // Incoming media/ops rebuild the card DOM, including presentation classes.
  if (document.body.classList.contains('presenting')) {
    glide.cancel();
    Present.apply(false);
  }
}

/* Move the selected-part highlight inside a card that is already mounted.
   Returns false if there is no such card on screen, in which case the caller
   still needs a full redraw. */
function markSelected() {
  const el = mountedEls.get(Atlas.sel.cardId);
  if (!el) return false;
  for (const n of el.querySelectorAll('.cmp.selcmp')) n.classList.remove('selcmp');
  if (Atlas.sel.cmpId) el.querySelector(`[data-k="${Atlas.sel.cmpId}"]`)?.classList.add('selcmp');
  return true;
}

/** Put one card's element where the model says it is. */
function paintCard(id) {
  const el = mountedEls.get(id), c = Atlas.card(id);
  if (el && c) { el.style.left = c.x + 'px'; el.style.top = c.y + 'px'; }
}

/* Pointer events can arrive faster than the screen refreshes, and routing every
   arrow is real work. Coalescing to one pass per frame means a fast drag does the
   work once per painted frame instead of several times for the same frame. */
let arrowFrame = 0;
function queueArrows() {
  if (arrowFrame) return;
  // The flag is cleared before the work, not after, so a throw inside routing
  // cannot leave it stuck on and silently stop arrows redrawing for good.
  arrowFrame = requestAnimationFrame(() => { arrowFrame = 0; renderArrows(); });
}

// ---------------------------------------------------------------- frames
//
/* A frame names a group of cards (KOB-105): it is drawn round them, and Present shows it as one stop.
   It holds its cards, never a place, so it goes wherever they go, dragged, laid out along the arrows or
   tidied. A card can be in more than one. Each is changed whole, by its id (the setFrame change). */

const FRAME_PAD = 24, FRAME_HEAD = 34;
const frameEls = new Map();

/** The board's frames: each `{ id, name, members: [{ cardId }] }`. */
const framesOf = (board = Atlas.board) =>
  Array.isArray(board?.frames) ? board.frames.filter(f => f && typeof f.id === 'string') : [];
const frameById = id => framesOf().find(f => f.id === id) || null;
const frameName = f => (typeof f?.name === 'string' && f.name.trim()) || 'Frame';
const memberIds = f => (Array.isArray(f?.members) ? f.members : []).map(m => m?.cardId).filter(id => typeof id === 'string');

/** A frame's cards that are on the board itself (not inside another card), in its own order. */
function frameCards(f, byId = new Map(Atlas.board.cards.map(c => [c.id, c]))) {
  return [...new Set(memberIds(f))].map(id => byId.get(id)).filter(Boolean);
}

/** Where a frame is drawn, in board pixels: round its cards, with room for its name above them. None
 *  when none of its cards is on the board. */
function frameBox(f, byId) {
  const cards = frameCards(f, byId);
  if (!cards.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of cards) {
    x0 = Math.min(x0, c.x); y0 = Math.min(y0, c.y);
    x1 = Math.max(x1, c.x + (c._w || DEFAULT_W)); y1 = Math.max(y1, c.y + (c._h || 160));
  }
  return { x: x0 - FRAME_PAD, y: y0 - FRAME_PAD - FRAME_HEAD,
           w: x1 - x0 + 2 * FRAME_PAD, h: y1 - y0 + 2 * FRAME_PAD + FRAME_HEAD };
}

/** Draw every frame round its cards, behind them and their arrows. Cheap: a board has a few. */
function drawFrames() {
  const vp = document.getElementById('viewport');
  let layer = document.getElementById('frames');
  if (!layer) { layer = document.createElement('div'); layer.id = 'frames'; vp.prepend(layer); }
  const frames = framesOf();
  const byId = frames.length ? new Map(Atlas.board.cards.map(c => [c.id, c])) : null;
  const drawn = new Set();
  for (const f of frames) {
    const box = frameBox(f, byId);
    if (!box) continue;
    drawn.add(f.id);
    let el = frameEls.get(f.id);
    if (!el || !el.isConnected) {
      el = document.createElement('div');
      el.className = 'frame';
      el.dataset.frame = f.id;
      el.innerHTML = '<button type="button" class="framename"></button>';
      layer.appendChild(el);
      frameEls.set(f.id, el);
    }
    Object.assign(el.style, { left: box.x + 'px', top: box.y + 'px', width: box.w + 'px', height: box.h + 'px' });
    // Being renamed, it holds a field instead, which is left alone.
    const label = el.querySelector(':scope > .framename');
    const name = frameName(f);
    if (label && label.textContent !== name) {
      label.textContent = name;
      label.setAttribute('aria-label', `Frame ${name}: select its cards`);
      label.dataset.tip = window.READONLY ? name : 'Click to select its cards, double-click to rename';
    }
  }
  for (const [id, el] of frameEls) if (!drawn.has(id)) { el.remove(); frameEls.delete(id); }
}

/** A name no frame on the board has yet: Frame 1, Frame 2… */
function freshFrameName() {
  const taken = new Set(framesOf().map(frameName));
  let n = 1;
  while (taken.has(`Frame ${n}`)) n++;
  return `Frame ${n}`;
}

/** Frame the selected cards, then let the name be written straight away. */
function frameSelection() {
  const top = new Set(Atlas.board.cards);
  const cards = actedOn().filter(c => top.has(c));
  if (!cards.length) { flash('Select the cards to frame first'); return; }
  const id = nid('f');
  const frame = { id, name: freshFrameName(), members: cards.map(c => ({ cardId: c.id })) };
  Atlas.apply({ type: 'setFrame', frameId: id, frame }, { label: 'Frame cards' });
  // The cards are let go, so the bar over them is out of the way of the name.
  Atlas.select(null, null);
  renameFrame(id);
}

/** Rename a frame where it is drawn: its name becomes a field. Enter or leaving it keeps what is
 *  written, Escape keeps the old name. */
function renameFrame(id) {
  if (window.READONLY) return;
  // Zoomed far out, as a phone opens a board, the name is too small to write: the frame comes close first.
  if (camera.z < 0.75) showFrame(id);
  drawFrames();
  const el = frameEls.get(id), f = frameById(id);
  const label = el?.querySelector(':scope > .framename');
  if (!label || !f) return;
  const input = document.createElement('input');
  input.className = 'frameinput';
  input.value = frameName(f);
  input.maxLength = 80;
  input.setAttribute('aria-label', 'Frame name');
  label.replaceWith(input);
  let done = false;
  const finish = keep => {
    if (done) return;
    done = true;
    const now = frameById(id);
    const name = input.value.replace(/\s+/g, ' ').trim();
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'framename';
    input.replaceWith(back);
    if (keep && now && name && name !== frameName(now)) {
      Atlas.apply({ type: 'setFrame', frameId: id, frame: { ...now, name } }, { label: 'Rename frame' });
    } else drawFrames();
  };
  input.addEventListener('keydown', e => {
    e.stopPropagation();
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
  });
  input.addEventListener('blur', () => finish(true));
  input.focus();
  input.select();
}

/** Put the selected cards in a frame, or take them out of it. */
function setFrameMembers(id, cards, inside) {
  const f = frameById(id), top = new Set(Atlas.board.cards);
  cards = cards.filter(c => top.has(c));
  if (!f || !cards.length) return;
  const ids = memberIds(f).filter(x => !cards.some(c => c.id === x));
  if (inside) ids.push(...cards.map(c => c.id));
  Atlas.apply({ type: 'setFrame', frameId: id, frame: { ...f, members: ids.map(cardId => ({ cardId })) } },
    { label: inside ? 'Add to frame' : 'Take out of frame' });
}

function removeFrame(id) {
  if (frameById(id)) Atlas.apply({ type: 'setFrame', frameId: id }, { label: 'Remove frame' });
}

/** Bring a frame into view, all of it. */
function showFrame(id) {
  const box = frameById(id) && frameBox(frameById(id));
  if (box) camera.fitTo([{ x: box.x, y: box.y, _w: box.w, _h: box.h }], 1);
}

// A press on a frame's name selects its cards; two rename it.
document.addEventListener('click', e => {
  const label = e.target.closest?.('#frames .framename');
  if (!label) return;
  const id = label.closest('[data-frame]')?.dataset.frame;
  const f = id && frameById(id);
  if (!f) return;
  if (e.detail === 2 && !window.READONLY) { renameFrame(id); return; }
  Atlas.pick(frameCards(f).map(c => c.id));
});

// ---------------------------------------------------------------- comments
//
// Comments on cards (KOB-107) are kept by the page around the board, beside it, so writing one never
// changes the board. The page says how many open threads each card has and whether this person may
// comment. A card with open threads wears a badge with their count, over its corner, that moves with
// it; the badge, or Comment in the bar over one selected card, asks the page to show that card's threads.

const Talk = { counts: new Map(), canComment: false };
const talkEls = new Map();

/** A short name for a card: the first words it shows. */
function cardName(id) {
  const c = Atlas.card(id);
  if (!c) return null;
  return cardWords(c).split('\n').map(s => s.trim()).find(Boolean)?.slice(0, 60) || 'Untitled card';
}

function showComments(cardId) {
  if (window.Bridge) Bridge.tell('comments', cardId ? { cardId } : {});
}

function drawTalk() {
  const vp = document.getElementById('viewport');
  if (!vp || !Atlas.board) return;
  let layer = document.getElementById('talk');
  if (!layer) { layer = document.createElement('div'); layer.id = 'talk'; vp.appendChild(layer); unzoomed(layer); }
  const drawn = new Set();
  for (const [cardId, n] of Talk.counts) {
    const found = Atlas.find(cardId);
    if (!found || !n) continue;
    let x, y;
    if (!found.parent) { x = found.card.x + (found.card._w || 0); y = found.card.y; }
    else {
      // A card inside another is placed by its parent's layout: read where it ended up.
      const el = cardElement(cardId);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      ({ x, y } = camera.toBoard(r.right, r.top));
    }
    drawn.add(cardId);
    let el = talkEls.get(cardId);
    if (!el || !el.isConnected) {
      el = document.createElement('button');
      el.type = 'button';
      el.className = 'talk';
      el.dataset.talk = cardId;
      layer.appendChild(el);
      talkEls.set(cardId, el);
    }
    el.style.left = x + 'px';
    el.style.top = y + 'px';
    const label = `${n} open ${n === 1 ? 'comment' : 'comments'} on ${cardName(cardId)}`;
    if (el.textContent !== String(n)) el.textContent = String(n);
    if (el.getAttribute('aria-label') !== label) { el.setAttribute('aria-label', label); el.dataset.tip = label; }
  }
  for (const [id, el] of talkEls) if (!drawn.has(id)) { el.remove(); talkEls.delete(id); }
}

document.addEventListener('click', e => {
  const badge = e.target.closest?.('#talk .talk');
  if (badge) showComments(badge.dataset.talk);
});

// ---------------------------------------------------------------- people
//
// Who else is on the board (KOB-109). The page keeps the board's presence room; it tells the canvas where
// everyone else's pointer is and which card they have selected, and the canvas tells it the same of this
// page. Each person is drawn in their colour: a pointer with their name, and a ring round the card they are
// on, so someone on a phone, with no pointer, still shows where they are. Gone when they leave.

let people = [];
const personEls = new Map();

/** Where a card is on the board, read off the page for one inside another. */
function cardBox(id) {
  const found = Atlas.find(id);
  if (!found) return null;
  if (!found.parent) {
    const c = found.card;
    return c._w ? { x: c.x, y: c.y, w: c._w, h: c._h || 0 } : null;
  }
  const el = cardElement(id);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  const a = camera.toBoard(r.left, r.top), b = camera.toBoard(r.right, r.bottom);
  return { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
}

function drawPeople() {
  const vp = document.getElementById('viewport');
  if (!vp || !Atlas.board) return;
  let layer = document.getElementById('people');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'people';
    layer.setAttribute('aria-hidden', 'true');
    vp.appendChild(layer);
    unzoomed(layer);
  }
  const live = new Set();
  for (const p of people) {
    live.add(p.tab);
    let els = personEls.get(p.tab);
    if (!els || !els.pointer.isConnected) {
      const pointer = document.createElement('div');
      pointer.className = 'person';
      pointer.innerHTML = '<svg viewBox="0 0 16 16"><path d="M2 1.5l11.5 6.2-5.2 1.3-2.5 5z"/></svg><span></span>';
      const ring = document.createElement('div');
      ring.className = 'personring';
      ring.innerHTML = '<span></span>';
      layer.append(ring, pointer);
      els = { pointer, ring };
      personEls.set(p.tab, els);
    }
    for (const el of [els.pointer, els.ring]) {
      el.style.setProperty('--h', p.hue);
      const label = el.querySelector('span');
      if (label.textContent !== p.name) label.textContent = p.name;
    }
    const at = typeof p.x === 'number' && typeof p.y === 'number';
    els.pointer.hidden = !at;
    if (at) { els.pointer.style.left = p.x + 'px'; els.pointer.style.top = p.y + 'px'; }
    const box = p.card ? cardBox(p.card) : null;
    els.ring.hidden = !box;
    if (box) Object.assign(els.ring.style, { left: box.x + 'px', top: box.y + 'px', width: box.w + 'px', height: box.h + 'px' });
  }
  for (const [tab, els] of personEls) {
    if (live.has(tab)) continue;
    els.pointer.remove(); els.ring.remove();
    personEls.delete(tab);
  }
}

/* This page's own pointer and selected card, for the others: the pointer at most every 50ms, and only
   a mouse's or pen's (a finger on the board is a gesture, not something to point with). */
const sharePointer = (() => {
  let last = 0, timer = 0, at = null;
  const flush = () => { timer = 0; last = performance.now(); if (window.Bridge) Bridge.tell('pointer', at); };
  return (point) => {
    at = point;
    if (timer) return;
    const wait = 50 - (performance.now() - last);
    if (wait <= 0) flush(); else timer = setTimeout(flush, wait);
  };
})();
let sharedCard;
function sharePicked() {
  const card = Atlas.board && onBoard() ? actedOn()[0]?.id ?? null : null;
  if (card === sharedCard) return;
  sharedCard = card;
  if (window.Bridge) Bridge.tell('picked', card);
}

// ---------------------------------------------------------------- arrows
//
// Anchors are chosen from the facing sides at draw time, so moving or resizing a
// card reroutes rather than leaving a line pointing at where it used to be.

const GAP_ARROW = 10;
const CLEAR = 10;          // how far a route stays off a card it is passing

function rectOf(c) { return { x: place(c.x), y: place(c.y), w: place(c._w), h: place(c._h) }; }

/* Every card near a run, without asking every card on the board.
 *
 * Routing and its cache key both need that list, and taking it by scanning the
 * whole board once per arrow is O(arrows × cards): one pass over a 2,000-card
 * board cost 104ms, which is v1's "work proportional to the board, per frame"
 * wearing a different hat. A uniform grid answers it in the size of the answer.
 *
 * Rebuilt per pass rather than maintained. A pass already walks every card once
 * to draw them, so building it is free next to what it saves, and an index that
 * could go stale would be a new way to route an arrow straight through a card. */
const CELL = 1000;

function nearIndex(cards) {
  const cells = new Map();
  for (const c of cards) {
    const i1 = Math.floor((c.x + (c._w || 0)) / CELL), j1 = Math.floor((c.y + (c._h || 0)) / CELL);
    for (let i = Math.floor(c.x / CELL); i <= i1; i++) {
      for (let j = Math.floor(c.y / CELL); j <= j1; j++) {
        const k = i + ',' + j, list = cells.get(k);
        if (list) list.push(c); else cells.set(k, [c]);
      }
    }
  }
  return (x0, y0, x1, y1) => {
    const out = new Set();
    for (let i = Math.floor(x0 / CELL); i <= Math.floor(x1 / CELL); i++) {
      for (let j = Math.floor(y0 / CELL); j <= Math.floor(y1 / CELL); j++) {
        for (const c of cells.get(i + ',' + j) || []) out.add(c);
      }
    }
    return out;
  };
}

/** Where an arrow leaves or meets a card, on a given side. */
function anchorOn(r, side) {
  const g = GAP_ARROW;
  switch (side) {
    case 'e': return { x: r.x + r.w + g, y: r.y + r.h / 2, dir: 'e' };
    case 'w': return { x: r.x - g,       y: r.y + r.h / 2, dir: 'w' };
    case 's': return { x: r.x + r.w / 2, y: r.y + r.h + g, dir: 's' };
    default:  return { x: r.x + r.w / 2, y: r.y - g,       dir: 'n' };
  }
}

/** Does an axis-aligned segment cut through any of these rectangles? */
function segHits(x1, y1, x2, y2, rects) {
  for (const r of rects) {
    if (Math.abs(x1 - x2) < 0.5) {
      if (x1 > r.x && x1 < r.x + r.w &&
          Math.max(y1, y2) > r.y && Math.min(y1, y2) < r.y + r.h) return true;
    } else {
      if (y1 > r.y && y1 < r.y + r.h &&
          Math.max(x1, x2) > r.x && Math.min(x1, x2) < r.x + r.w) return true;
    }
  }
  return false;
}

/** Does this segment set off the way the anchor points? */
function leavesCorrectly(a, b, dir) {
  const dx = b.x - a.x, dy = b.y - a.y;
  if (dir === 'e') return dx >= -0.5;
  if (dir === 'w') return dx <= 0.5;
  if (dir === 's') return dy >= -0.5;
  return dy <= 0.5;
}

/**
 * Route an arrow so it respects every card it passes.
 *
 * A single dog-leg has one free variable, which is not enough on a grid: some
 * runs have to step around two ways at once. So this is a real orthogonal search
 * rather than a handful of guessed channels.
 *
 * The lattice is built only from the coordinates that can matter: the two
 * anchors, and each nearby card's edges pushed out by the clearance. That is a
 * few hundred nodes at most, so A* over it costs well under a millisecond and
 * can run while a card is being dragged.
 */
function routeArrow(a, b, near, arrowId) {
  // `near` is already only the cards that can be in the way. Give each of them
  // the clearance a route keeps off a card it is passing.
  const rects = near.map(r => ({ x: r.x - CLEAR, y: r.y - CLEAR, w: r.w + CLEAR * 2, h: r.h + CLEAR * 2 }));

  const dx = (b.x + b.w / 2) - (a.x + a.w / 2);
  const dy = (b.y + b.h / 2) - (a.y + a.h / 2);
  const sidesFor = (primary) => primary === 'h'
    ? (dx >= 0 ? ['e', 's', 'n', 'w'] : ['w', 's', 'n', 'e'])
    : (dy >= 0 ? ['s', 'e', 'w', 'n'] : ['n', 'e', 'w', 's']);
  const startSides = sidesFor(Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v');
  const endSides = sidesFor(Math.abs(dx) >= Math.abs(dy) ? 'h' : 'v')
    .map(sd => ({ e: 'w', w: 'e', s: 'n', n: 's' }[sd]));

  const remembered = arrowId ? routeMemory.get(arrowId) : null;
  let best = null;
  const trySides = (starts, ends) => {
    for (const ss of starts) {
      for (const es of ends) {
        const p = anchorOn(a, ss), q = anchorOn(b, es);
        const path = latticePath(p, q, rects, [a, b]);
        if (!path) continue;
        // Favour the obvious facing sides, and favour whatever this arrow used
        // last, so it settles instead of hunting.
        let cost = path.cost
                 + (ss === startSides[0] ? 0 : 90)
                 + (es === endSides[0] ? 0 : 90)
                 + (path.pts.length - 2) * 40;
        if (remembered && remembered.ss === ss && remembered.es === es) cost *= 0.8;
        if (!best || cost < best.cost) best = { pts: path.pts, cost, ss, es };
        if (best.cost < Math.abs(dx) + Math.abs(dy) + 160) return true;
      }
    }
    return false;
  };
  if (!trySides(startSides.slice(0, 2), endSides.slice(0, 2))) {
    trySides(startSides, endSides);
  }
  if (best && arrowId) routeMemory.set(arrowId, { ss: best.ss, es: best.es });

  // Fully enclosed: draw the direct line rather than nothing at all.
  if (!best) {
    const p = anchorOn(a, dx >= 0 ? 'e' : 'w'), q = anchorOn(b, dx >= 0 ? 'w' : 'e');
    return { pts: [p, { x: (p.x + q.x) / 2, y: p.y }, { x: (p.x + q.x) / 2, y: q.y }, q], cost: 0 };
  }
  return best;
}

/** A* over the lattice of interesting coordinates. Turns cost extra. */
function latticePath(p, q, rects, ownRects) {
  // Padding wider than the gap between two cards seals the corridor between
  // them, and the search then reports no path at all. Hug the edges instead and
  // add the middle of every real gap as a channel.
  const pad = 4;
  const xs = new Set([p.x, q.x]);
  const ys = new Set([p.y, q.y]);
  for (const r of rects) {
    xs.add(r.x - pad); xs.add(r.x + r.w + pad); xs.add(r.x + r.w / 2);
    ys.add(r.y - pad); ys.add(r.y + r.h + pad); ys.add(r.y + r.h / 2);
  }
  const gapMids = (edges) => {
    const sorted = [...edges].sort((m, n) => m - n);
    const out = [];
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i] - sorted[i - 1] > 16) out.push((sorted[i] + sorted[i - 1]) / 2);
    }
    return out;
  };
  for (const v of gapMids(rects.flatMap(r => [r.x, r.x + r.w]))) xs.add(v);
  for (const v of gapMids(rects.flatMap(r => [r.y, r.y + r.h]))) ys.add(v);
  // Give the anchors somewhere to step out to before turning.
  const step = 46;
  if (p.dir === 'e') xs.add(p.x + step); if (p.dir === 'w') xs.add(p.x - step);
  if (p.dir === 's') ys.add(p.y + step); if (p.dir === 'n') ys.add(p.y - step);
  if (q.dir === 'e') xs.add(q.x + step); if (q.dir === 'w') xs.add(q.x - step);
  if (q.dir === 's') ys.add(q.y + step); if (q.dir === 'n') ys.add(q.y - step);

  const X = [...xs].sort((m, n) => m - n);
  const Y = [...ys].sort((m, n) => m - n);
  if (X.length * Y.length > 4000) return null;      // refuse to grind
  const xi = new Map(X.map((v, i) => [v, i]));
  const yi = new Map(Y.map((v, i) => [v, i]));

  const blocked = (x1, y1, x2, y2) => segHits(x1, y1, x2, y2, rects);
  // A card may be left and entered, but not travelled across.
  const overOwn = (x1, y1, x2, y2) => segHits(x1, y1, x2, y2, ownRects);

  const si = xi.get(p.x), sj = yi.get(p.y);
  const ti = xi.get(q.x), tj = yi.get(q.y);
  const key = (i, j, d) => (j * X.length + i) * 4 + d;
  const DIRS = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const dirIndex = { e: 0, w: 1, s: 2, n: 3 };

  // Binary heap. Sorting the whole frontier on every pop turned a sub-millisecond
  // search into a five-millisecond one.
  const heap = [];
  const push = (node) => {
    heap.push(node);
    let c = heap.length - 1;
    while (c > 0) {
      const par = (c - 1) >> 1;
      if (heap[par].f <= heap[c].f) break;
      [heap[par], heap[c]] = [heap[c], heap[par]];
      c = par;
    }
  };
  const pop = () => {
    const top = heap[0], last = heap.pop();
    if (heap.length) {
      heap[0] = last;
      let c = 0;
      for (;;) {
        const l = c * 2 + 1, r = l + 1;
        let m = c;
        if (l < heap.length && heap[l].f < heap[m].f) m = l;
        if (r < heap.length && heap[r].f < heap[m].f) m = r;
        if (m === c) break;
        [heap[m], heap[c]] = [heap[c], heap[m]];
        c = m;
      }
    }
    return top;
  };
  push({ i: si, j: sj, d: dirIndex[p.dir], g: 0, f: 0 });
  const seen = new Map();
  const came = new Map();
  const h = (i, j) => Math.abs(X[i] - q.x) + Math.abs(Y[j] - q.y);

  let found = null;
  let guard = 0;
  while (heap.length && guard++ < 20000) {
    const cur = pop();
    const ck = key(cur.i, cur.j, cur.d);
    if (seen.has(ck) && seen.get(ck) <= cur.g) continue;
    seen.set(ck, cur.g);

    if (cur.i === ti && cur.j === tj) { found = cur; break; }

    for (let d = 0; d < 4; d++) {
      const ni = cur.i + DIRS[d][0], nj = cur.j + DIRS[d][1];
      if (ni < 0 || nj < 0 || ni >= X.length || nj >= Y.length) continue;
      const x1 = X[cur.i], y1 = Y[cur.j], x2 = X[ni], y2 = Y[nj];
      if (blocked(x1, y1, x2, y2)) continue;
      const own = overOwn(x1, y1, x2, y2);
      const g = cur.g + Math.abs(x2 - x1) + Math.abs(y2 - y1)
              + (d === cur.d ? 0 : 40) + (own ? 1200 : 0);
      const nk = key(ni, nj, d);
      if (seen.has(nk) && seen.get(nk) <= g) continue;
      came.set(nk, { i: cur.i, j: cur.j, d: cur.d });
      push({ i: ni, j: nj, d, g, f: g + h(ni, nj) });
    }
  }
  if (!found) return null;

  const pts = [];
  let node = { i: found.i, j: found.j, d: found.d };
  while (node) {
    pts.push({ x: X[node.i], y: Y[node.j] });
    node = came.get(key(node.i, node.j, node.d));
  }
  pts.reverse();
  pts[0] = p;
  pts[pts.length - 1] = q;

  // Collapse the lattice's collinear steps into real corners.
  const out = [pts[0]];
  for (let i = 1; i < pts.length - 1; i++) {
    const a2 = out[out.length - 1], b2 = pts[i], c2 = pts[i + 1];
    const straight = (Math.abs(a2.x - b2.x) < .5 && Math.abs(b2.x - c2.x) < .5)
                  || (Math.abs(a2.y - b2.y) < .5 && Math.abs(b2.y - c2.y) < .5);
    if (!straight) out.push(b2);
  }
  out.push(pts[pts.length - 1]);
  out[0].dir = p.dir;
  out[out.length - 1].dir = q.dir;
  return { pts: out, cost: found.g };
}

/** Waypoints to an SVG path: right angles, with just enough radius that a corner is not a notch. */
function wirePath(points) {
  if (!points || points.length < 2) return '';
  const pts = points.map(p => ({ x: place(p.x), y: place(p.y) }));
  const r = 8;
  let d = `M ${pts[0].x} ${pts[0].y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const prev = pts[i - 1], cur = pts[i], next = pts[i + 1];
    const inX = Math.sign(cur.x - prev.x), inY = Math.sign(cur.y - prev.y);
    const outX = Math.sign(next.x - cur.x), outY = Math.sign(next.y - cur.y);
    const back = Math.min(r, Math.hypot(cur.x - prev.x, cur.y - prev.y) / 2);
    const fwd  = Math.min(r, Math.hypot(next.x - cur.x, next.y - cur.y) / 2);
    d += ` L ${cur.x - inX * back} ${cur.y - inY * back}`;
    d += ` Q ${cur.x} ${cur.y} ${cur.x + outX * fwd} ${cur.y + outY * fwd}`;
  }
  const last = pts[pts.length - 1];
  return d + ` L ${last.x} ${last.y}`;
}

function head(end) {
  const q = { x: place(end.x), y: place(end.y) };
  const a = { e: Math.PI, w: 0, s: -Math.PI / 2, n: Math.PI / 2 }[end.dir] ?? 0;
  const s = 8, spread = 0.42;
  const p1 = [q.x + s * Math.cos(a - spread), q.y + s * Math.sin(a - spread)];
  const p2 = [q.x + s * Math.cos(a + spread), q.y + s * Math.sin(a + spread)];
  return `${q.x},${q.y} ${p1[0]},${p1[1]} ${p2[0]},${p2[1]}`;
}

const routeCache = new Map();
/* Which sides an arrow last used. A route that is only marginally better is not
   worth switching to: an arrow that keeps flipping between two equally good
   paths while a card moves reads as a glitch, however correct each frame is. */
const routeMemory = new Map();

/* The route each arrow came out with last time, and where every card was when
 * that happened.
 *
 * A route is decided by its two cards and by whatever is near the run, so an
 * arrow whose run is nowhere near anything that has moved cannot have changed.
 * One rectangle test answers that, where asking the cache costs a grid query and
 * a key built out of every rectangle near the run. On a 2,000-card board that is
 * the difference between dragging a card at sixty frames a second and at
 * seventeen, and the two thousand routes it saves re-deriving were all already
 * right. */
const routeLast = new Map();   // arrowId -> route
const lastRects = new Map();   // cardId -> { x, y, w, h } as of the last pass

function forgetRoutes() {
  routeCache.clear(); routeMemory.clear(); routeLast.clear(); lastRects.clear();
}

/** Everything that has moved since the last pass, as one rectangle. */
function movedSince(cards) {
  // Nothing remembered, or a card has come or gone: take it that all of it moved.
  if (!lastRects.size || lastRects.size !== cards.length) return null;
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  for (const c of cards) {
    const was = lastRects.get(c.id);
    if (!was) return null;
    const w = c._w || 0, h = c._h || 0;
    if (was.x === c.x && was.y === c.y && was.w === w && was.h === h) continue;
    x0 = Math.min(x0, was.x, c.x);            y0 = Math.min(y0, was.y, c.y);
    x1 = Math.max(x1, was.x + was.w, c.x + w); y1 = Math.max(y1, was.y + was.h, c.y + h);
  }
  return x0 === Infinity ? { x0: 0, y0: 0, x1: 0, y1: 0, empty: true } : { x0, y0, x1, y1 };
}

/** Every card on the board by id, nested ones included. One walk, not one each. */
function cardsById() {
  const map = new Map();
  const walk = list => { for (const c of list) { map.set(c.id, c); if (c.children?.length) walk(c.children); } };
  walk(Atlas.board.cards);
  return map;
}

function rememberRects(cards) {
  lastRects.clear();
  for (const c of cards) lastRects.set(c.id, { x: c.x, y: c.y, w: c._w || 0, h: c._h || 0 });
}

function cachedRoute(from, to, index, arrowId) {
  const a = rectOf(from), b = rectOf(to);
  // The window a route can be affected by: the two cards, plus a margin.
  const x0 = Math.min(a.x, b.x) - 260, y0 = Math.min(a.y, b.y) - 260;
  const x1 = x0 + Math.abs(a.x - b.x) + Math.max(a.w, b.w) + 520;
  const y1 = y0 + Math.abs(a.y - b.y) + Math.max(a.h, b.h) + 520;

  // The cells the grid hands back are conservative, so test the rectangles too.
  const near = [];
  for (const c of index(x0, y0, x1, y1)) {
    if (c.id === from.id || c.id === to.id) continue;
    const r = rectOf(c);
    if (r.x < x1 && r.x + r.w > x0 && r.y < y1 && r.y + r.h > y0) near.push(r);
  }
  near.sort((p, q) => p.x - q.x || p.y - q.y);   // the key must not depend on grid order

  let key = (arrowId || '') + `|${a.x},${a.y},${a.w},${a.h}|${b.x},${b.y},${b.w},${b.h}`;
  for (const r of near) key += `|${r.x},${r.y},${r.w},${r.h}`;
  const hit = routeCache.get(key);
  if (hit) return hit;

  const route = routeArrow(a, b, near, arrowId);
  /* Room for every arrow on the board and then some. A flat 400 meant a board
     with more arrows than that flushed the cache part way through its own pass,
     so the next pass re-routed everything the last one had just worked out. */
  if (routeCache.size > Math.max(800, (Atlas.board?.arrows?.length || 0) * 3)) routeCache.clear();
  routeCache.set(key, route);
  return route;
}

/* Each arrow keeps its own element, and only an arrow whose drawing or lane changed
   is touched. Writing all of them again on every click cost a 600-arrow board three
   milliseconds of a sixteen-millisecond frame (KOB-80). */
const arrowEls = new Map();   // arrow id -> { g, html, live }
const SVG_NS = 'http://www.w3.org/2000/svg';

function renderArrows(preview) {
  const svg = document.getElementById('wires');
  if (!svg) return;
  // Frames and comment badges are drawn from the same places, so they follow a drag as the arrows do.
  drawFrames();
  drawTalk();
  drawPeople();
  const arrows = Atlas.board.arrows || [];
  // Two groups, each faded as a whole. Which group an arrow is in is the only
  // thing that decides how strongly it draws.
  if (!svg.querySelector(':scope > g.lane.rest')) {
    svg.innerHTML = '<g class="lane rest"></g><g class="lane live"></g><g class="lane draft"></g>';
    arrowEls.clear();
  }
  const [restLane, liveLane, draftLane] = svg.querySelectorAll(':scope > g.lane');
  const seen = new Set();

  const cards = Atlas.board.cards;
  const moved = movedSince(cards);
  const index = nearIndex(cards);
  /* Every card by id, once.
   *
   * `Atlas.card` is a walk of the whole board, and an arrow needs two of them.
   * On a 2,000-card board that is four thousand walks of two thousand cards —
   * eight million steps — to redraw a picture that in the usual case has not
   * changed at all, and it was the largest single cost left in dragging. */
  const byId = cardsById();
  for (const a of arrows) {
    const from = byId.get(a.from.cardId), to = byId.get(a.to.cardId);
    if (!from || !to) continue;

    // Clear of everything that moved, and already drawn once: it is still right.
    let route = null;
    const prev = routeLast.get(a.id);
    if (prev && moved) {
      const fr = rectOf(from), tr = rectOf(to);
      const x0 = Math.min(fr.x, tr.x) - 260, y0 = Math.min(fr.y, tr.y) - 260;
      const x1 = x0 + Math.abs(fr.x - tr.x) + Math.max(fr.w, tr.w) + 520;
      const y1 = y0 + Math.abs(fr.y - tr.y) + Math.max(fr.h, tr.h) + 520;
      if (moved.empty || moved.x0 > x1 || moved.x1 < x0 || moved.y0 > y1 || moved.y1 < y0) route = prev;
    }
    if (!route) route = cachedRoute(from, to, index, a.id);
    routeLast.set(a.id, route);
    if (!route) continue;
    const on = Atlas.sel.arrowId === a.id;
    // An arrow is live when it belongs to the selected card, so picking a card
    // lights up what it connects to and lets the rest of the board recede.
    const isLive = on || (Atlas.sel.cardId &&
                          (a.from.cardId === Atlas.sel.cardId || a.to.cardId === Atlas.sel.cardId));

    /* The markup a route draws as only changes when the route or its emphasis
       does — never with the camera, and not because some
       other card moved. Building two thousand path strings a frame, all of them
       identical to last frame's, was the rest of what made dragging on a large
       board slow. Which group it goes in is not part of it: a lane is faded as a
       whole, so moving an arrow between them changes nothing about the arrow. */
    if (route.html === undefined || route.on !== on || route.label !== a.label) {
      const pts = route.pts, q = pts[pts.length - 1], cls = on ? ' on' : '';
      const mid = pts[Math.floor(pts.length / 2)];
      route.html = `<path d="${wirePath(pts)}" class="wire${cls}" data-arrow="${attrEsc(a.id)}"/>`
                 + `<polygon points="${head(q)}" class="wirehead${cls}" data-arrow="${attrEsc(a.id)}"/>`
                 + (a.label ? `<text class="wirelabel" x="${place(mid.x)}" y="${place(mid.y) - 6}">${esc(a.label)}</text>` : '');
      route.on = on; route.label = a.label;
    }
    seen.add(a.id);
    let el = arrowEls.get(a.id);
    if (!el || !el.g.isConnected) {
      el = { g: document.createElementNS(SVG_NS, 'g'), html: null, live: null };
      arrowEls.set(a.id, el);
    }
    if (el.html !== route.html) { el.g.innerHTML = route.html; el.html = route.html; }
    // Live last, so a lit arrow reads over the bundle it belongs to.
    if (el.live !== isLive || !el.g.parentNode) { (isLive ? liveLane : restLane).appendChild(el.g); el.live = isLive; }
  }
  for (const [id, el] of arrowEls) if (!seen.has(id)) { el.g.remove(); arrowEls.delete(id); }

  draftLane.innerHTML = preview
    ? `<path d="M ${preview.x0} ${preview.y0} L ${preview.x1} ${preview.y1}" class="wire preview"/>` : '';
  rememberRects(cards);
}

/** A card with a forced height must never silently swallow its content. */
/* Far out (below FAR_ZOOM) text is too small to read, and laying it out was most of what a big
   board cost to open and to pan (KOB-83). style.css draws a `.far` card as its box. A card that has
   been drawn costs something to turn either way (coming back in, 116ms in one frame on 500 cards),
   so the cards turn a few a frame, nearest the middle first. A card made while the queue runs takes
   the camera's side at once, and so does a board being opened, which nothing has drawn yet. */
const FAR_STEP = 40;
const farQueue = new Set();
let farTick = 0;

function setFar() {
  cancelAnimationFrame(farTick);
  farQueue.clear();
  if (!Atlas.board) return;
  const mid = camera.toBoard(innerWidth / 2, innerHeight / 2);
  const byId = cardsById();
  const away = id => {
    const c = byId.get(id);
    return c ? Math.hypot(c.x + (c._w || DEFAULT_W) / 2 - mid.x, c.y + (c._h || 160) / 2 - mid.y) : Infinity;
  };
  const turn = [...mountedEls].filter(([, el]) => el.classList.contains('far') !== camera.far).map(([id]) => id);
  for (const id of turn.sort((a, b) => away(a) - away(b))) farQueue.add(id);
  stepFar();
}

function stepFar(all = false) {
  let n = 0;
  for (const id of farQueue) {
    farQueue.delete(id);
    mountedEls.get(id)?.classList.toggle('far', camera.far);
    if (!all && ++n === FAR_STEP) break;
  }
  cancelAnimationFrame(farTick);
  if (farQueue.size) farTick = requestAnimationFrame(() => stepFar());
  else if (!camera.far) markClipped();
}

function markClipped() {
  // Far out a card's contents are not laid out, and asking how tall they are would lay them out.
  // setFar calls this again once every card is back.
  if (camera.far || farQueue.size) return;
  for (const c of Atlas.board.cards) {
    if (c.height.mode !== 'fixed') continue;
    const el = mountedEls.get(c.id);
    const box = el?.querySelector(':scope > .cbody');
    if (box) el.classList.toggle('clipped', box.scrollHeight > box.clientHeight + 2);
  }
}

// ---------------------------------------------------------------- camera

/* The rail covers the left edge of the canvas, the way the sidebar covers the
   right. Neither moves the stage — every screen coordinate on this page is
   measured from the window — so both are insets the camera has to know about
   when it decides what "in view" means. Presenting hides the rail. */
function railInset() {
  // In the hub the tool rail sits over the left edge; presenting hides it.
  const tools = document.getElementById('tools');
  if (!tools || document.body.classList.contains('presenting') || document.body.classList.contains('readonly')) return 0;
  const r = tools.getBoundingClientRect();
  // A column down the left, or a row along the bottom on narrow screens. Measured against the window's
  // height, the column read as a row on a window over twice its height, and Fit put cards under it.
  return r.height > r.width ? r.right + 12 : 0;
}

/* What the bars take of the window's foot: the tool bar, 56px tall and 12px up, with 16px clear of it. Where it
   and the view bar cannot share a line it sits 60px higher (dock.js, and chrome.css on a phone). That goes by
   the room beside the panel, with every button showing, so the board's preview can tell the same
   (footOf in src/boards/previewLayout.ts). */
function footInset() {
  const side = document.getElementById('side');
  const free = innerWidth - (side.classList.contains('hidden') ? 0 : side.offsetWidth);
  const oneLine = innerWidth < 841 ? 656 : innerWidth < 1080 ? 984 : 1224;
  return document.body.classList.contains('readonly') || free >= oneLine ? 84 : 144;
}

/** What the rail, the panel and the bars leave of the window, 40px clear on each side and 70px above. */
function freeCanvas() {
  const side = document.getElementById('side'), rail = railInset();
  return {
    rail,
    availW: innerWidth - rail - (side.classList.contains('hidden') ? 80 : side.offsetWidth + 60),
    availH: Math.max(innerHeight - 70 - footInset(), 80),
  };
}

/* Whether the panel is up is a preference, not a per-board accident.
 *
 * It opened every single time, so the first thing to do on every board was close
 * it again — and until you did, the canvas was 320px narrower than the window
 * and Fit framed the board into what was left. Closed is the default, because
 * the canvas is the thing and the panel is one key away (⌘\). */
const sidebarHidden = () => document.getElementById('side').classList.contains('hidden');

function paintSidebar(hidden) {
  document.getElementById('side').classList.toggle('hidden', hidden);
  document.body.classList.toggle('sidehidden', hidden);
}

function setSidebar(hidden) {
  paintSidebar(hidden);
  settings.side = hidden ? 'hidden' : 'open';
  Store.writeSettings(settings);
}

/* How the map and the patch under the mouse draw: without the graphics card, which these few dots and boxes do not need. Drawn with it
   each is a picture the browser keeps for itself, and one is enough for the canvas and its frame to be kept as well: 220 MB more
   from the first move of the mouse over the canvas. */
const PLAIN = { willReadFrequently: true };

/* The overview map (KOB-110): every card on the board as a small box, the board's frames round them, and
   the part of the board in view as a highlighted box. A click or a drag on it moves the camera there; nothing on the board moves. It is drawn on
   a canvas element, once a frame at most, so a 2,000-card board costs a few milliseconds. */
const Overview = (() => {
  const W = 220, H = 150, PAD = 8;
  let on = false, queued = 0, map = null, dragging = false;
  const box = () => document.getElementById('overview');
  /** The board's cards and the view, in board units, and how they fit the map. */
  function layout() {
    const cards = Atlas.board?.cards || [];
    const list = framesOf();
    const byId = list.length ? new Map(cards.map(c => [c.id, c])) : null;
    const frames = list.map(f => frameBox(f, byId)).filter(Boolean);
    const side = document.getElementById('side');
    const right = innerWidth - (side.classList.contains('hidden') ? 0 : side.offsetWidth);
    const a = camera.toBoard(railInset(), 0), b = camera.toBoard(right, innerHeight);
    const view = { x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y };
    let x0 = view.x, y0 = view.y, x1 = view.x + view.w, y1 = view.y + view.h;
    for (const c of cards) {
      x0 = Math.min(x0, c.x); y0 = Math.min(y0, c.y);
      x1 = Math.max(x1, c.x + (c._w || DEFAULT_W)); y1 = Math.max(y1, c.y + (c._h || 120));
    }
    for (const f of frames) {
      x0 = Math.min(x0, f.x); y0 = Math.min(y0, f.y);
      x1 = Math.max(x1, f.x + f.w); y1 = Math.max(y1, f.y + f.h);
    }
    const s = Math.min((W - 2 * PAD) / Math.max(x1 - x0, 1), (H - 2 * PAD) / Math.max(y1 - y0, 1));
    const ox = PAD + ((W - 2 * PAD) - (x1 - x0) * s) / 2 - x0 * s;
    const oy = PAD + ((H - 2 * PAD) - (y1 - y0) * s) / 2 - y0 * s;
    return { cards, frames, view, s, ox, oy };
  }
  function draw() {
    const canvas = document.getElementById('overviewMap');
    if (!on || !canvas || !Atlas.board) return;
    const dpr = devicePixelRatio || 1;
    if (canvas.width !== W * dpr) { canvas.width = W * dpr; canvas.height = H * dpr; }
    const g = canvas.getContext('2d', PLAIN);
    g.setTransform(dpr, 0, 0, dpr, 0, 0);
    g.clearRect(0, 0, W, H);
    map = layout();
    const css = getComputedStyle(document.documentElement);
    const ink = css.getPropertyValue('--muted-foreground').trim();
    const ring = css.getPropertyValue('--ring').trim();
    g.globalAlpha = 0.7;
    g.strokeStyle = ink;
    g.lineWidth = 1;
    for (const f of map.frames) g.strokeRect(map.ox + f.x * map.s, map.oy + f.y * map.s, f.w * map.s, f.h * map.s);
    g.globalAlpha = 0.45;
    g.fillStyle = ink;
    for (const c of map.cards) {
      g.fillRect(map.ox + c.x * map.s, map.oy + c.y * map.s,
        Math.max((c._w || DEFAULT_W) * map.s, 1.5), Math.max((c._h || 120) * map.s, 1.5));
    }
    const v = map.view;
    g.globalAlpha = 0.12;
    g.fillStyle = ring;
    g.fillRect(map.ox + v.x * map.s, map.oy + v.y * map.s, v.w * map.s, v.h * map.s);
    g.globalAlpha = 1;
    g.strokeStyle = ring;
    g.lineWidth = 1.5;
    g.strokeRect(map.ox + v.x * map.s, map.oy + v.y * map.s, v.w * map.s, v.h * map.s);
  }
  /** The board at a point on the map goes to the middle of the view. */
  function go(e) {
    if (!map) return;
    const r = document.getElementById('overviewMap').getBoundingClientRect();
    const bx = (e.clientX - r.left - map.ox) / map.s, by = (e.clientY - r.top - map.oy) / map.s;
    const mid = visibleCentre();
    camera.x = mid.x - bx * camera.z;
    camera.y = mid.y - by * camera.z;
    camera.apply();
  }
  function wire() {
    const canvas = document.getElementById('overviewMap');
    if (!canvas || canvas.dataset.wired) return;
    canvas.dataset.wired = '1';
    canvas.addEventListener('pointerdown', (e) => {
      e.preventDefault(); e.stopPropagation();
      dragging = true;
      canvas.setPointerCapture?.(e.pointerId);
      go(e);
    });
    canvas.addEventListener('pointermove', (e) => { if (dragging) go(e); });
    const stop = () => { dragging = false; };
    canvas.addEventListener('pointerup', stop);
    canvas.addEventListener('pointercancel', stop);
  }
  function show(next) {
    on = next;
    const el = box();
    if (el) el.hidden = !on;
    const btn = document.querySelector('#status [data-act="overview"]');
    btn?.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn?.classList.toggle('on', on);
    if (on) { showKeys(false); wire(); draw(); }
  }
  return {
    toggle: () => show(!on),
    hide: () => { if (on) show(false); },
    /** Draw again on the next frame: the camera or the board changed. */
    schedule() {
      if (!on || queued) return;
      queued = requestAnimationFrame(() => { queued = 0; draw(); });
    },
  };
})();

/* ---------------------------------------------------------------- export
   Saving the board, or the selected cards, as a picture or a PDF (KOB-108). The page around the frame
   draws #viewport into an image; this readies it and puts it back after. Every card in the region is
   mounted, however far off, and drawn whole rather than as the box a far-out view shows, and the marks
   of editing (handles, outlines, the faded arrows) are off while it is drawn. */
const EXPORT_PAD = 40;
let exportWas = null;

/** The cards an export of the selection takes: the picked cards, or the one selected. */
function exportPicked() {
  if (!Atlas.board) return [];
  if (Atlas.picked.size) return [...Atlas.picked];
  const id = Atlas.sel.cardId && rootCardId(Atlas.sel.cardId);
  return id ? [id] : [];
}

/** Ready the board to be drawn, and say where on it: the whole board, or around the selected cards. */
function exportScene(which) {
  if (!Atlas.board || exportWas) return null;
  const only = which === 'selection' ? new Set(exportPicked()) : null;
  if (only && !only.size) return null;
  exportWas = { far: camera.far };
  camera.far = false;
  document.body.classList.add('exporting');
  // Mount everything first: a card that has never been on screen has no measured size yet.
  pinned = new Set(Atlas.board.cards.map(c => c.id));
  render();
  farQueue.clear();
  for (const el of mountedEls.values()) el.classList.remove('far');
  markClipped();
  const cards = Atlas.board.cards.filter(c => !only || only.has(c.id));
  if (!cards.length) { exportDone(); return null; }
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  const take = (x, y, w, h) => { x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x + w); y1 = Math.max(y1, y + h); };
  for (const c of cards) take(c.x, c.y, c._w || DEFAULT_W, c._h || 160);
  // The whole board takes its arrows too, labels and all, which can run outside every card.
  const wires = only ? null : document.getElementById('wires')?.getBBox?.();
  if (wires && wires.width + wires.height > 0) take(wires.x, wires.y, wires.width, wires.height);
  // And its frames (KOB-105). The selection takes a frame only when every card in it is selected.
  drawFrames();
  for (const f of framesOf()) {
    const box = frameBox(f), inside = !only || frameCards(f).every(c => only.has(c.id));
    frameEls.get(f.id)?.classList.toggle('out', !inside);
    if (box && inside) take(box.x, box.y, box.w, box.h);
  }
  const scene = {
    x: Math.floor(x0 - EXPORT_PAD), y: Math.floor(y0 - EXPORT_PAD),
    width: Math.ceil(x1 - x0 + 2 * EXPORT_PAD), height: Math.ceil(y1 - y0 + 2 * EXPORT_PAD),
    cards: cards.length, background: getComputedStyle(document.body).backgroundColor,
  };
  /* The arrows' layer is a pixel wide and lets them spill out of it, which a drawn copy cuts off. For the
     picture it covers the region instead, with the same coordinates inside. */
  const layer = document.getElementById('wires');
  if (layer) {
    Object.assign(layer.style, { left: scene.x + 'px', top: scene.y + 'px', width: scene.width + 'px', height: scene.height + 'px' });
    layer.setAttribute('viewBox', `${scene.x} ${scene.y} ${scene.width} ${scene.height}`);
  }
  return scene;
}

/** Back as it was: only the cards near the view mounted, far out drawn as boxes again. */
function exportDone() {
  if (!exportWas) return;
  document.body.classList.remove('exporting');
  for (const el of frameEls.values()) el.classList.remove('out');
  const layer = document.getElementById('wires');
  if (layer) {
    for (const k of ['left', 'top', 'width', 'height']) layer.style.removeProperty(k);
    layer.removeAttribute('viewBox');
  }
  pinned = new Set();
  camera.far = exportWas.far;
  exportWas = null;
  render();
  if (camera.far) setFar();
}

Atlas.exportPicked = exportPicked;
Atlas.exportScene = exportScene;
Atlas.picture = name => Store.mediaSrc(name);
Atlas.exportDone = exportDone;
Atlas.cardName = cardName;

const unzoomed = (layer) => layer?.style.setProperty('--unzoom', String(1 / camera.z));

// Only the small patch under the pointer changes. One frame per move, none at rest.
const swell = (() => {
  const radius = 156;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let patch, frame, x, y, ink, enabled;
  function hide() {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (patch && !patch.hidden) patch.hidden = true;
  }
  function theme() {
    hide();
    const style = getComputedStyle(document.documentElement);
    ink = style.getPropertyValue('--ring').trim();
    enabled = !reduced.matches && document.documentElement.dataset.art !== 'off' &&
      parseFloat(style.getPropertyValue('--dur-fast')) > 1;
  }
  function draw() {
    frame = 0;
    const grid = document.getElementById('dots');
    if (!patch) {
      patch = document.createElement('canvas');
      patch.id = 'swell';
      patch.width = patch.height = 2 * radius;
      patch.setAttribute('aria-hidden', 'true');
      grid.after(patch);
    }
    const g = patch.getContext('2d', PLAIN);
    const step = parseFloat(grid.style.backgroundSize);
    patch.hidden = false;
    patch.style.transform = `translate(${x - radius}px, ${y - radius}px)`;
    g.clearRect(0, 0, patch.width, patch.height);
    g.fillStyle = ink;
    const start = (offset) => ((offset - 99 + radius) % step + step) % step;
    for (let i = start(camera.x - x); i < patch.width; i += step) {
      for (let j = start(camera.y - y); j < patch.height; j += step) {
        const weight = 1 - Math.hypot(i - radius, j - radius) / radius;
        if (weight <= 0) continue;
        g.globalAlpha = weight;
        g.beginPath();
        g.arc(i, j, 1 + 5 * weight, 0, Math.PI * 2);
        g.fill();
      }
    }
  }
  theme();
  reduced.addEventListener('change', theme);
  addEventListener('krnl-theme', theme);
  return { hide, move(event) {
    if (!enabled || event.buttons || event.pointerType !== 'mouse') return hide();
    x = event.clientX;
    y = event.clientY;
    if (!frame) frame = requestAnimationFrame(draw);
  } };
})();

const camera = {
  x: 40, y: 30, z: 1, far: false, zooming: false,
  /** The zoom the cards were last drawn at. */
  _drawn: 1,
  apply() {
    // Its picture is stretched and shrunk while somebody is at the canvas, and drawn again only where it would look soft, or is far larger
    // than it is seen. On the way in it is then drawn at 100%, so that a zoom from far away is drawn again once.
    const stretch = this.z / this._drawn;
    const soft = this.zooming ? stretch > 1.6 && this._drawn < 1 : stretch > 1;
    if (soft || stretch < (this.zooming ? 0.25 : 0.6) || (!handOff && stretch !== 1)) {
      this._drawn = this.zooming && soft ? 1 : this.z;
      document.getElementById('viewport').style.transform = `scale(${this._drawn})`;
    }
    document.getElementById('pan').style.transform = `translate(${this.x}px, ${this.y}px) scale(${this.z / this._drawn})`;
    // The grid belongs to the board, not to the screen. Panning it while leaving
    // its spacing fixed is what read as parallax: everything else zoomed and it
    // did not. Spacing now scales with the camera and steps in powers of four, so
    // it stays legible from 15% to 400% without ever drifting out of step.
    const grid = document.getElementById('dots');
    let step = 26 * this.z;
    while (step < 13) step *= 4;
    while (step > 96) step /= 4;
    if (step !== this._step) {
      this._step = step;
      grid.style.backgroundSize = `${step}px ${step}px`;
    }
    grid.style.transform = `translate(${this.x % step}px, ${this.y % step}px)`;
    swell.hide();
    const l = document.getElementById('zoomLabel');
    const label = Math.round(this.z * 100) + '%';
    if (l && l.textContent !== label) l.textContent = label;
    // Comment badges and people's pointers stay one size on screen, so they can be read and pressed at any
    // zoom. Only their layers carry this: set on #viewport, every card inherits it and each zoom restyles the
    // whole board, 40 fps at Fit on 500 cards (KOB-75).
    for (const id of ['talk', 'people']) unzoomed(document.getElementById(id));
    // A little way past the line before turning back, so a pinch held at 20% does not flicker.
    // Mid-zoom the cards stay as they are, and turn once it rests (zoomGesture).
    const far = this.z < FAR_ZOOM * (this.far ? 1.1 : 1);
    if (far !== this.far && !this.zooming && !exportWas) { this.far = far; setFar(); }
    // The buttons say when there is no further to go (KOB-113).
    const atFloor = this.z <= MIN_ZOOM, atTop = this.z >= MAX_ZOOM;
    if (atFloor !== this._atFloor || atTop !== this._atTop) {
      this._atFloor = atFloor; this._atTop = atTop;
      const out = document.querySelector('#status [data-act="zoomOut"]'), inn = document.querySelector('#status [data-act="zoomIn"]');
      if (out) out.disabled = atFloor;
      if (inn) inn.disabled = atTop;
    }
    /* On a normal board nothing here depends on the camera, so the camera does
       no work beyond the transform. Only a virtualised board needs to re-cull.
       Not the arrows: they are drawn in board coordinates inside #viewport, so
       this transform already moves them and nothing about a route depends on
       where the camera is. Re-routing them here redrew a picture identical to
       the one already on screen, at 104ms a frame on a 2,000-card board — ten
       frames a second, for nothing. */
    if (Atlas.board && virtualising()) syncMounted();
    queuePictures();
    Overview.schedule();
  },
  toBoard(sx, sy) { return { x: (sx - this.x) / this.z, y: (sy - this.y) / this.z }; },

  /* Bring a card into view without moving if it is already there. Stepping the
     camera on every jump makes the board swim about under you; it should only
     move when the thing you asked for is off the edge. */
  reveal(c) {
    const pad = 70, foot = footInset();
    const w = (c._w || DEFAULT_W) * this.z, h = (c._h || 160) * this.z;
    const sx = c.x * this.z + this.x, sy = c.y * this.z + this.y;
    const side = document.getElementById('side');
    const left = railInset() + pad;
    const right = innerWidth - (side.classList.contains('hidden') ? pad : side.offsetWidth + pad);
    if (sx < left) this.x += left - sx;
    else if (sx + w > right) this.x -= (sx + w) - right;
    if (sy < pad) this.y += pad - sy;
    else if (sy + h > innerHeight - foot) this.y -= (sy + h) - (innerHeight - foot);
    this.apply();
  },
  zoomAt(sx, sy, f) {
    // Zooming stops at 15%, or wherever Fit left a big board below that: zooming out
    // never zooms in.
    const nz = Math.min(Math.max(this.z * f, Math.min(MIN_ZOOM, this.z)), MAX_ZOOM);
    if (nz === this.z) return false;
    const b = this.toBoard(sx, sy);
    this.z = nz; this.x = sx - b.x * nz; this.y = sy - b.y * nz;
    this.apply();
    return true;
  },
  fit() {
    // A boot-time retry can arrive after Present has taken over the camera.
    if (document.body.classList.contains('presenting')) return;
    const cs = Atlas.board.cards;
    if (!cs.length) return;
    const free = freeCanvas();

    // At boot the window has not laid out yet and innerWidth reads 0, which made
    // the available width negative and pinned zoom to the 15% floor. Wait for a
    // real viewport rather than fitting to a lie.
    if (free.availW < 200 || innerHeight < 160) {
      // setTimeout rather than requestAnimationFrame: rAF never fires while the
      // window is hidden or occluded, which would leave the camera unset forever.
      if (this._fitTries === undefined) this._fitTries = 0;
      if (this._fitTries++ < 40) setTimeout(() => this.fit(), 50);
      return;
    }
    this._fitTries = 0;

    measure();
    // Frames reach past their cards, their names above them (KOB-105): the whole of each is fitted.
    const frames = framesOf().map(f => frameBox(f)).filter(Boolean).map(b => ({ x: b.x, y: b.y, _w: b.w, _h: b.h }));
    this.fitTo([...cs, ...frames], 1, free);
    this._fitted = { x: this.x, y: this.y, z: this.z };
  },
  /** Fit these cards in the canvas, zooming in no further than `most`. Zoom to
   *  selection fits the selected cards with it (KOB-111); only the camera moves. */
  fitTo(cs, most, { rail, availW, availH } = freeCanvas()) {
    if (!cs.length) return;
    const x0 = Math.min(...cs.map(c => c.x)), y0 = Math.min(...cs.map(c => c.y));
    const x1 = Math.max(...cs.map(c => c.x + (c._w || DEFAULT_W)));
    const y1 = Math.max(...cs.map(c => c.y + (c._h || 160)));
    const w = Math.max(x1 - x0, 1), hgt = Math.max(y1 - y0, 1);

    // No lower bound. Manual zooming stops at 15% so you cannot lose yourself in
    // empty space, but Fit has one job and a floor stops it doing it: a board
    // taller than about seven screens simply would not fit, and the bottom of it
    // stayed off screen, which reads as the button being broken.
    this.z = Math.min(Math.min(availW / w, availH / hgt), most);
    this.x = rail + 40 - x0 * this.z + Math.max(0, (availW - w * this.z) / 2);
    // Centre on both axes. Leaving the vertical alone pinned a wide board to the
    // top of the window with all the slack below it, which read as Fit not
    // having done anything.
    this.y = 70 - y0 * this.z + Math.max(0, (availH - hgt * this.z) / 2);
    this.apply();
  },
  /** Still exactly where the last Fit left it: the reader has not moved yet. */
  untouchedSinceFit() {
    const f = this._fitted;
    return !!f && f.x === this.x && f.y === this.y && f.z === this.z;
  },
};

/* While somebody is at the canvas, it and its dots are pictures the browser moves: painting 200 cards again at each step took a whole
   core. Making the canvas's takes a few frames, so it is made as the pointer comes, before anything moves. Once the canvas is left alone
   it is painted with the page, at the zoom it is seen at, and nothing is kept for it. */
const LEFT_ALONE = 15_000;
let handAt = 0, handOff = 0;
function inHand() {
  handAt = performance.now();
  if (handOff) return;
  const stage = document.getElementById('stage');
  stage.dataset.hand = '';
  const look = () => {
    const left = handAt + LEFT_ALONE - performance.now();
    handOff = left > 0 ? setTimeout(look, left) : 0;
    if (handOff) return;
    delete stage.dataset.hand;
    camera.apply();
  };
  handOff = setTimeout(look, LEFT_ALONE);
}
for (const sign of ['pointermove', 'pointerdown', 'wheel', 'keydown']) addEventListener(sign, inHand, { capture: true, passive: true });

/* While a wheel or a pinch zooms, cards stay as they are (KOB-114). Once the zoom rests, far-out cards turn to
   boxes or back. */
const ZOOM_REST = 200;
let zoomRest = 0;
function zoomGesture() {
  camera.zooming = true;
  clearTimeout(zoomRest);
  zoomRest = setTimeout(() => {
    camera.zooming = false;
    camera.apply();
  }, ZOOM_REST);
}

// ---------------------------------------------------------------- sidebar

let tab = 'selection';

function h(html) { const d = document.createElement('div'); d.innerHTML = html.trim(); return d.firstElementChild; }

function drawSidebar() {
  const body = document.getElementById('body');
  document.querySelectorAll('#tabs button').forEach(b => {
    b.classList.toggle('on', b.dataset.tab === tab);
    b.setAttribute('aria-selected', b.dataset.tab === tab ? 'true' : 'false');
  });
  body.innerHTML = tab === 'board' ? boardPanel()
    : tab === 'history' ? historyPanel()
    : selectionPanel();
  wireSidebar();
  if (typeof Selbar !== 'undefined') Selbar.update();
}

const switchHTML = (on, attr, label) =>
  `<button class="switch" role="switch" aria-checked="${on ? 'true' : 'false'}" aria-label="${attrEsc(label)}" ${attr}></button>`;

function boardPanel() {
  const b = Atlas.board;
  const count = b.cards.length;
  const parts = b.cards.reduce((n, c) => n + c.components.length, 0);
  const loose = count - flowedIds().size;
  return `
  <div class="sec">
    <h3>Layout</h3>
    <div class="field"><label for="flowSwitch" class="wide">Arrange along the arrows</label>
      ${switchHTML(flowOn(), 'id="flowSwitch" data-act="toggleFlow"', 'Arrange along the arrows')}</div>
    <div class="muted">${flowOn()
      ? `Connected cards keep their places: an arrow leads right, and a fork gets its own lane. ${loose
          ? `${loose === 1 ? 'The card' : `The ${loose} cards`} with no arrows ${loose === 1 ? 'stays' : 'stay'} where you put ${loose === 1 ? 'it' : 'them'}.`
          : 'A card with no arrows stays where you put it.'}`
      : 'Nothing moves on its own. You place every card.'}</div>
    ${flowOn() ? `
    <div class="field" style="margin-top:12px"><label>Long chains</label><div class="grow"><div class="seg">
      <button class="b ${wrapOn() ? 'on' : ''}" data-wrap="1" aria-pressed="${wrapOn()}">Wrap</button>
      <button class="b ${wrapOn() ? '' : 'on'}" data-wrap="0" aria-pressed="${!wrapOn()}">One row</button>
    </div></div></div>` : `
    <button class="b wide" data-act="tidy">Tidy once</button>`}
  </div>

  <div class="sec">
    <div class="field"><label for="pushSwitch" class="wide">Dragging pushes cards aside</label>
      ${switchHTML(dragPushes(), 'id="pushSwitch" data-act="togglePush"', 'Dragging pushes cards aside')}</div>
    <div class="muted">${dragPushes()
      ? 'While you drag, the cards in the way move, and stay moved.'
      : 'A drag moves only the cards you picked. Cards may overlap while you arrange them.'}</div>
  </div>

  ${boardFramesHTML()}

  <div class="sec">
    <div class="muted">${count} card${count === 1 ? '' : 's'}, ${parts} part${parts === 1 ? '' : 's'}</div>
  </div>`;
}

const ICON_SHOW = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
const ICON_REMOVE = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

/** The board's frames (KOB-105), each renamed, shown or removed here. */
function boardFramesHTML() {
  const frames = framesOf();
  const ro = !!window.READONLY;
  return `<div class="sec">
    <h3>Frames</h3>
    ${frames.length ? `<ul class="framelist" aria-label="Frames">${frames.map(f => {
      const name = frameName(f), n = frameCards(f).length;
      return `<li>
        <input class="url" data-framename="${attrEsc(f.id)}" value="${attrEsc(name)}" maxlength="80"
          aria-label="Name of frame ${attrEsc(name)}"${ro ? ' readonly' : ''}>
        <span class="readout">${n} card${n === 1 ? '' : 's'}</span>
        <button class="b ico" data-frameshow="${attrEsc(f.id)}" aria-label="Show ${attrEsc(name)}" data-tip="Show"${n ? '' : ' disabled'}>${ICON_SHOW}</button>
        ${ro ? '' : `<button class="b ico" data-frameremove="${attrEsc(f.id)}" aria-label="Remove frame ${attrEsc(name)}" data-tip="Remove the frame. Its cards stay.">${ICON_REMOVE}</button>`}
      </li>`;
    }).join('')}</ul>
    <div class="muted">Present shows each frame as one stop, under its name.</div>`
    : `<div class="muted">Select cards, then Frame in the bar over them: Present shows a frame as one stop, under its name.</div>`}
  </div>`;
}

/** Which frames the selected cards are in, to put them in or take them out, and a new frame for them. */
function cardFramesHTML(cards) {
  const top = new Set(Atlas.board.cards);
  cards = cards.filter(c => top.has(c));
  if (!cards.length || window.READONLY) return '';
  const frames = framesOf();
  return `<div class="sec">
    <h3>Frames</h3>
    ${frames.map((f, i) => {
      const ids = new Set(memberIds(f));
      const on = cards.every(c => ids.has(c.id));
      return `<div class="field"><label for="in-${i}" class="wide">In ${esc(frameName(f))}</label>
        ${switchHTML(on, `id="in-${i}" data-framein="${attrEsc(f.id)}"`, `In ${frameName(f)}`)}</div>`;
    }).join('')}
    <button class="b wide" data-act="frame">${cards.length === 1 ? 'Frame this card' : `Frame these ${cards.length} cards`}</button>
  </div>`;
}

/** Every piece of text on these cards, and on the cards inside them. */
function textParts(cards) {
  const out = [];
  const walk = c => {
    for (const { cmp } of allCmps(c)) if (isTextKind(cmp.kind)) out.push({ cardId: c.id, cmp });
    (c.children || []).forEach(walk);
  };
  cards.forEach(walk);
  return out;
}

/** The text a size applies to: the part being edited, or every part of the selected cards. */
function sizeTargets() {
  const k = Atlas.sk;
  if (k && !Atlas.picked.size && isTextKind(k.kind)) return [{ cardId: Atlas.sc.id, cmp: k }];
  return textParts(actedOn());
}

function colourHTML(cards) {
  const same = cards.every(c => c.chrome.background && c.chrome.fill === cards[0].chrome.fill);
  const shown = same ? (cards[0].chrome.fill === 'ink' ? 'paper' : cards[0].chrome.fill) : null;
  return `<div class="sec"><h3>Colour</h3><div class="swrow">${NOTE_COLOURS.map(([f, name]) =>
    `<button class="sw" data-fill="${f}" style="--fill:var(${FILLS[f]})" data-tip="${name}" aria-label="${name}" aria-pressed="${shown === f}"></button>`).join('')}
  </div></div>`;
}

function shapeHTML(cards) {
  const kinds = new Set(cards.map(c => shapeOf(c) || 'card'));
  const one = kinds.size === 1 ? [...kinds][0] : null;
  return `<div class="sec"><h3>Shape</h3><div class="seg">${[['card', 'Card'], ...SHAPES].map(([v, name]) =>
    `<button class="b ico ${one === v ? 'on' : ''}" data-shape="${v}" aria-label="${name}" aria-pressed="${one === v}" data-tip="${name}"><svg viewBox="0 0 24 24" aria-hidden="true">${SHAPE_ICONS[v]}</svg></button>`).join('')}
  </div></div>`;
}

function borderHTML(cards) {
  const on = cards.every(c => c.chrome.border);
  return `<div class="sec"><div class="field"><label for="borderSwitch" class="wide">Border</label>
    ${switchHTML(on, 'id="borderSwitch" data-border', 'Border')}</div></div>`;
}

function textSizeHTML() {
  const parts = sizeTargets();
  if (!parts.length) return '';
  const sizes = new Set(parts.map(p => textSize(p.cmp)));
  const one = sizes.size === 1 ? [...sizes][0] : null;
  const whole = !(Atlas.sk && !Atlas.picked.size && isTextKind(Atlas.sk.kind));
  return `<div class="sec"><h3>${whole ? 'Text size' : 'Text size of this part'}</h3><div class="seg">${TEXT_SIZES.map(([v, short, name]) =>
    `<button class="b ${one === v ? 'on' : ''}" data-textsize="${v}" aria-label="${name}" aria-pressed="${one === v}" data-tip="${name}">${short}</button>`).join('')}
  </div></div>`;
}

/* The three choices, for whatever is selected. The inspector and the bar over the
   selection both call these. One change for many cards is one undo step. */
function applyOps(ops, label) {
  if (!ops.length) return;
  if (ops.length === 1) Atlas.apply(ops[0], { label });
  else Atlas.apply({ type: 'batch', ops }, { label });
}
function setFill(fill) {
  applyOps(actedOn().map(card => ({ type: 'setChrome', cardId: card.id, patch: { background: true, fill } })), 'Card colour');
}
/** A card becomes a shape, or a card again ('card'). */
function setShape(v) {
  const want = v === 'card' ? null : v;
  applyOps(actedOn().filter(card => shapeOf(card) !== want).map(card => want
    ? { type: 'setChrome', cardId: card.id, patch: { shape: want } }
    : { type: 'setChrome', cardId: card.id, patch: {}, unset: ['shape'] }), 'Card shape');
}
function toggleBorder() {
  const cards = actedOn();
  const on = !cards.every(card => card.chrome.border);
  applyOps(cards.map(card => ({ type: 'setChrome', cardId: card.id, patch: { border: on } })), 'Card border');
}
function setTextSize(v) {
  applyOps(sizeTargets().filter(p => textSize(p.cmp) !== v)
    .map(p => ({ type: 'patchComponent', cardId: p.cardId, cmpId: p.cmp.id, patch: { textSize: v } })), 'Text size');
}

function selectionPanel() {
  const c = Atlas.sc, k = Atlas.sk;
  if (Atlas.picked.size) {
    const cards = actedOn();
    return `<div class="sec"><h3 class="title">${cards.length} cards selected</h3>
      <div class="muted">Drag one to move them all. Shift-click adds or removes a card, and Esc lets go.</div></div>
      ${colourHTML(cards)}
      ${shapeHTML(cards)}
      ${borderHTML(cards)}
      ${textSizeHTML()}
      ${cardFramesHTML(cards)}
      <div class="sec row">
        <button class="b" data-act="duplicate">Duplicate</button>
        <button class="b danger" data-act="deleteCard">Delete</button>
      </div>`;
  }
  const arrow = Atlas.sel.arrowId ? (Atlas.board.arrows || []).find(a => a.id === Atlas.sel.arrowId) : null;
  if (arrow) {
    const name = id => { const x = Atlas.card(id); return x ? esc(componentLabel(x.components[0] || { kind: 'card' }) || 'a card') : 'a card'; };
    return `<div class="sec"><h3 class="title">Arrow</h3>
      <div class="muted">From “${name(arrow.from.cardId)}” to “${name(arrow.to.cardId)}”.</div></div>
      <div class="sec"><h3><label for="arrowLabel">Label</label></h3>
        <input class="url" id="arrowLabel" data-arrowlabel maxlength="${ARROW_LABEL_MAX}" placeholder="What joins them, e.g. depends on"
          value="${attrEsc(arrow.label || '')}"></div>
      <div class="sec row">
        <button class="b" data-act="reverseArrow">Reverse</button>
        <button class="b danger" data-act="delete">Delete</button>
      </div>`;
  }
  if (!c) {
    return `<div class="sec"><h3 class="title">Nothing selected</h3>
      <div class="muted">Click a card to select it, and click again to edit its text. Drag across the canvas to select several cards.</div>
      <button class="b wide primary" data-act="newCard">New card</button></div>`;
  }

  const sizing = (axis) => {
    const s = c[axis];
    const measured = Math.round((axis === 'width' ? c._w : c._h) || 0);
    return `<div class="field"><label>${axis === 'width' ? 'Width' : 'Height'}</label><div class="grow">
      <div class="seg">
        <button class="b ${s.mode === 'hug' ? 'on' : ''}" data-size="${axis}:hug" aria-pressed="${s.mode === 'hug'}">Auto</button>
        <button class="b ${s.mode === 'fixed' ? 'on' : ''}" data-size="${axis}:fixed" aria-pressed="${s.mode === 'fixed'}">Fixed</button>
      </div>
      ${s.mode === 'fixed'
        ? `<input class="num" data-sizeval="${axis}" aria-label="${axis === 'width' ? 'Width' : 'Height'} in pixels" value="${Math.round(s.value ?? measured)}">`
        : `<span class="readout">${measured}</span>`}
    </div></div>`;
  };

  return `
  ${colourHTML([c])}
  ${shapeHTML([c])}
  ${borderHTML([c])}
  ${textSizeHTML()}

  <div class="sec">
    <h3>Size</h3>
    ${sizing('width')}
    ${sizing('height')}
  </div>

  ${cardFramesHTML([c])}

  <div class="sec">
    <h3>Parts</h3>
    <div class="clist">
      ${allCmps(c).map(({ cmp: x, depth }) => `
        <div class="crow ${Atlas.sel.cmpId === x.id ? 'on' : ''}" data-pick="${attrEsc(x.id)}" style="padding-left:${8 + depth * 14}px">
          <span class="name">${esc(componentLabel(x))}</span>
          <span class="kind">${esc(KINDS.find(y => y[0] === x.kind)?.[1] ?? x.kind)}</span>
          <span class="acts">
            <button data-cmp="up:${attrEsc(x.id)}" aria-label="Move up" data-tip="Move up">↑</button>
            <button data-cmp="down:${attrEsc(x.id)}" aria-label="Move down" data-tip="Move down">↓</button>
            <button data-cmp="rm:${attrEsc(x.id)}" aria-label="Remove" data-tip="Remove">✕</button>
          </span>
        </div>`).join('') || '<div class="muted">Empty card.</div>'}
    </div>
    <select class="b wide" data-addsel aria-label="Add a part" style="margin-top:8px">
      <option value="">Add a part…</option>
      ${KINDS.filter(([v]) => v !== 'widget' || Store.widgets !== false).map(([v, n]) => `<option value="${v}">${n}</option>`).join('')}
    </select>
  </div>

  ${k ? `
  <div class="sec">
    <h3>When presenting</h3>
    ${(k.kind === 'bullets' || k.kind === 'checklist') ? `
      <div class="field"><label for="revealSwitch" class="wide">One point at a time</label>
        ${switchHTML(k.reveal !== false, 'id="revealSwitch" data-reveal="bullets"', 'One point at a time')}</div>
      <div class="muted">Each press shows the next point. Off, the whole list arrives with the card.</div>
    ` : `
      <div class="field"><label for="revealSwitch" class="wide">Its own step</label>
        ${switchHTML(k.reveal === true, 'id="revealSwitch" data-reveal="own"', 'Its own step')}</div>
      <div class="muted">On, this part waits for its own press. Off, it arrives with the card.</div>
    `}
  </div>` : ''}

  ${k && k.kind === 'link' ? `
  <div class="sec">
    <h3>Address</h3>
    <input class="url" data-linkaddr type="url" aria-label="Link address" placeholder="https://" value="${attrEsc(k.url || '')}">
    <div class="muted" style="margin-top:8px">Press Enter to fetch the preview again.</div>
  </div>` : ''}

  ${k && k.kind === 'board' ? `
  <div class="sec">
    <h3>Links to</h3>
    <select class="b wide" data-pickboard aria-label="Canvas to link to">
      <option value="">Choose a canvas…</option>
      ${UI.lib.index.filter(b => b.kind !== 'note' && b.path !== Store.path).map(b =>
        `<option value="${esc(b.id)}" ${k.boardId === b.id ? 'selected' : ''}>${esc(b.name)}</option>`).join('')}
    </select>
    <div class="muted" style="margin-top:8px">Double-click the card to open that canvas.</div>
  </div>` : ''}

  ${k && k.kind === 'widget' ? `
  <div class="sec">
    <h3>Widget</h3>
    <button class="b wide" data-act="newWidget">${k.file ? 'Replace HTML' : 'Create starter HTML'}</button>
    <div class="field" style="margin-top:8px"><label>Height</label><div class="grow">
      <input class="num" data-widgeth aria-label="Widget height in pixels" value="${Number(k.height) || 260}"></div></div>
  </div>` : ''}

  <div class="sec row">
    <button class="b" data-act="duplicate">Duplicate</button>
    <button class="b danger" data-act="deleteCard">Delete</button>
  </div>`;
}

function componentLabel(k) {
  if (k.text) return k.text.slice(0, 40);
  if (k.items) return k.items[0]?.slice(0, 40) ?? 'List';
  if (k.title) return k.title.slice(0, 40);
  return KINDS.find(x => x[0] === k.kind)?.[1] ?? k.kind;
}

// Undo matches stored labels. Only translate the old names when displaying them.
function historyTitle(label) {
  switch (label) {
    case 'Board': return 'Canvas';
    case 'Add board': return 'Add canvas link';
    case 'Tidy board': return 'Tidy canvas';
    case 'Link to board': return 'Link to canvas';
    case 'Edit board': return 'Edit canvas';
    default: return label;
  }
}

function historyPanel() {
  const undoRedo = `<div class="sec row">
      <button class="b" data-act="undo" ${Atlas.log.some(x => !x.theirs) ? '' : 'disabled'}>Undo</button>
      <button class="b" data-act="redo" ${Atlas.redoStack.length ? '' : 'disabled'}>Redo</button>
    </div>`;
  if (!Atlas.log.length) {
    return `${undoRedo}<div class="sec"><h3 class="title">No changes yet</h3>
      <div class="muted">Every change lands here, and you can take the canvas back to any of them.</div></div>`;
  }
  const fmt = t => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  // Who made each change (KOB-96): you, or the person or agent the server names.
  const who = e => e.theirs ? (e.by || 'Someone') : 'You';
  const rows = Atlas.log.map((e, i) => {
    const title = historyTitle(e.label);
    return `<button class="hrow ${i === Atlas.log.length - 1 ? 'now' : ''}" data-revert="${i}" data-tip="${esc(`${title}, by ${who(e)} at ${fmt(e.time)}`)}">
       <span class="name">${esc(title)}</span><span class="when">${esc(who(e))} · ${fmt(e.time)}</span></button>`;
  }).reverse().join('');
  return `${undoRedo}
  <div class="sec">
    <h3>Changes</h3>
    <div class="clist">${rows}</div>
    <div class="muted" style="margin-top:8px">Click a change to take the canvas back to it.</div>
  </div>`;
}

// ---------------------------------------------------------------- sidebar wiring

function wireSidebar() {
  const body = document.getElementById('body');
  const c = () => Atlas.sc, k = () => Atlas.sk;
  body.querySelectorAll('[data-fill]').forEach(b => b.onclick = () => setFill(b.dataset.fill));
  body.querySelectorAll('[data-shape]').forEach(b => b.onclick = () => setShape(b.dataset.shape));
  const border = body.querySelector('[data-border]');
  if (border) border.onclick = toggleBorder;
  body.querySelectorAll('[data-textsize]').forEach(b => b.onclick = () => setTextSize(b.dataset.textsize));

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

  body.querySelectorAll('[data-pick]').forEach(r => r.onclick = e => {
    if (e.target.closest('[data-cmp]')) return;
    Atlas.select(c().id, r.dataset.pick);
  });
  body.querySelectorAll('[data-cmp]').forEach(b => b.onclick = () => {
    const [act, id] = b.dataset.cmp.split(':');
    const hit = findCmp(c(), id);
    if (!hit) return;
    if (act === 'rm') Atlas.apply({ type: 'removeComponent', cardId: c().id, cmpId: id });
    else Atlas.apply({ type: 'moveComponent', cardId: c().id, cmpId: id, to: hit.index + (act === 'up' ? -1 : 1) });
  });
  const addSel = body.querySelector('[data-addsel]');
  if (addSel) addSel.onchange = () => {
    if (!addSel.value) return;
    Atlas.apply({ type: 'addComponent', cardId: c().id, component: newComponent(addSel.value) });
  };

  body.querySelectorAll('[data-wrap]').forEach(b => b.onclick = () => {
    if (wrapOn() !== (b.dataset.wrap === '1')) MENU.toggleWrap();
  });

  const reveal = body.querySelector('[data-reveal]');
  if (reveal) reveal.onclick = () => {
    const kind = reveal.dataset.reveal;
    const patch = kind === 'bullets'
      ? { reveal: k().reveal === false }          // lists stagger unless told not to
      : { reveal: k().reveal !== true };
    Atlas.apply({ type: 'patchComponent', cardId: c().id, cmpId: k().id, patch }, { label: 'Reveal setting' });
  };

  const pickBoard = body.querySelector('[data-pickboard]');
  if (pickBoard) pickBoard.onchange = () => {
    const target = UI.lib.index.find(b => b.id === pickBoard.value);
    Atlas.apply({ type: 'patchComponent', cardId: c().id, cmpId: k().id,
      patch: { boardId: pickBoard.value || null, boardName: target?.name || '' } }, { label: 'Link to board' });
  };
  const arrowLabel = body.querySelector('[data-arrowlabel]');
  if (arrowLabel) {
    const save = () => setArrowLabel(Atlas.sel.arrowId, arrowLabel.value);
    arrowLabel.onchange = save;
    arrowLabel.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); save(); arrowLabel.blur(); }
      else if (e.key === 'Escape') { arrowLabel.value = (Atlas.board.arrows || []).find(a => a.id === Atlas.sel.arrowId)?.label || ''; arrowLabel.blur(); }
    };
  }
  const linkAddr = body.querySelector('[data-linkaddr]');
  if (linkAddr) linkAddr.onkeydown = e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); setLink(c().id, k().id, linkAddr.value); }
  };
  const widgetH = body.querySelector('[data-widgeth]');
  if (widgetH) widgetH.onchange = () => Atlas.apply({ type: 'patchComponent', cardId: c().id, cmpId: k().id,
    patch: { height: Math.max(80, parseInt(widgetH.value, 10) || 260) } });

  body.querySelectorAll('[data-framename]').forEach(inp => {
    const id = inp.dataset.framename;
    inp.onchange = () => {
      const f = frameById(id), name = inp.value.replace(/\s+/g, ' ').trim();
      if (f && name && name !== frameName(f)) Atlas.apply({ type: 'setFrame', frameId: id, frame: { ...f, name } }, { label: 'Rename frame' });
      else inp.value = frameName(f);
    };
    inp.onkeydown = e => {
      if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); inp.blur(); }
      else if (e.key === 'Escape') { inp.value = frameName(frameById(id)); inp.blur(); }
    };
  });
  body.querySelectorAll('[data-frameshow]').forEach(b => b.onclick = () => showFrame(b.dataset.frameshow));
  body.querySelectorAll('[data-frameremove]').forEach(b => b.onclick = () => removeFrame(b.dataset.frameremove));
  body.querySelectorAll('[data-framein]').forEach(b => b.onclick = () =>
    setFrameMembers(b.dataset.framein, actedOn(), b.getAttribute('aria-checked') !== 'true'));

  body.querySelectorAll('[data-revert]').forEach(r => r.onclick = () => Atlas.revertTo(+r.dataset.revert));
  body.querySelectorAll('[data-act]').forEach(b => b.onclick = () => { if (Object.hasOwn(MENU, b.dataset.act)) MENU[b.dataset.act](); });
}

// ---------------------------------------------------------------- commands

const MENU = {
  // ------------------------------------------------------------- getting about
  goHome: () => UI.go('home'),
  goInbox: () => UI.go('inbox'),
  goTasks: () => UI.go('tasks'),
  goNotes: () => UI.go('notes'),
  goBoards: () => UI.go('boards'),
  palette: () => UI.palette.open(),
  capture: () => UI.capture.open(),

  // ------------------------------------------------------------- making things
  //
  // Nothing asks you to name it first. A new note is a note you are already
  // typing in, and what you write becomes its name.
  newNote: async () => {
    const r = await Store.createNote(null, 'Untitled note', '');
    await UI.refresh();
    UI.go('note', { path: r.path, fresh: true });
  },
  newTask: () => UI.capture.open(),
  newBoard: () => newBoard(null),
  newFolder: async () => {
    const name = await UI.prompt('New folder', 'New folder');
    if (!name) return;
    await Store.createFolder(null, name);
    await UI.refresh();
    if (onBoard() && tab === 'library') drawSidebar();
    UI.toast('Folder created');
  },
  library: () => UI.go('boards'),

  undo: () => Atlas.undo(),
  present: () => Present.start(),
  togglePush: () => {
    Atlas.apply({ type: 'setBoard', patch: { push: !dragPushes() } }, { label: 'Overlap mode' });
    flash(dragPushes() ? 'Dragging a card pushes the cards in its way aside' : 'A drag moves only the cards you picked');
  },
  toggleWrap: () => {
    const on = !wrapOn();
    Atlas.apply({ type: 'setBoard', patch: { wrap: on } }, { label: 'Wrapping' });
    flash(on ? 'Long chains wrap to a band below'
             : 'One row: the canvas runs right as far as the chain goes');
    camera.fit();
  },
  toggleFlow: () => {
    const on = !flowOn();
    // Turning it off leaves everything exactly where the layout last put it, so
    // this is a release rather than a change: the board you were looking at is
    // the board you keep, and now you can move things.
    if (on) { tidy(true); return; }
    Atlas.apply({ type: 'setBoard', patch: { flow: false } }, { label: 'Layout off' });
    flash('Free placement. The canvas stays as it is, and you can move anything.');
  },
  newWidget: async () => {
    const c = Atlas.sc, k = Atlas.sk;
    if (!c || !k || k.kind !== 'widget') return;
    const name = `${k.id}.html`;
    const html = `<!doctype html>
<meta charset="utf-8">
<style>
  body { margin:0; font:14px -apple-system,system-ui,sans-serif; color:#1B1A19;
         display:grid; place-items:center; height:100vh; background:transparent; }
  .bar { width:220px; height:14px; border-radius:7px; background:#E5E2DB; overflow:hidden; }
  .bar i { display:block; height:100%; width:0; background:#3B5BDB; animation:go 2.4s ease-in-out infinite alternate; }
  @keyframes go { to { width:100%; } }
  @media (prefers-reduced-motion: reduce) { .bar i { animation:none; width:50%; } }
</style>
<div>
  <p style="text-align:center;margin-bottom:10px">Anything you can write in HTML.</p>
  <div class="bar"><i></i></div>
</div>`;
    const r = await Store.writeWidget(name, html);
    Atlas.apply({ type: 'patchComponent', cardId: c.id, cmpId: k.id, patch: { file: r.name } }, { label: 'Create widget' });
    flash('Widget created in widgets/' + r.name);
  },
  toggleSide: () => setSidebar(!sidebarHidden()),
  /** The inspector, on what is selected; again to close it. */
  inspect: () => {
    if (!sidebarHidden() && tab === 'selection') { setSidebar(true); drawSidebar(); return; }
    tab = 'selection';
    setSidebar(false);
    drawSidebar();
  },
  keys: () => showKeys(),
  reveal: () => Store.revealInFinder(Store.path),
  redo: () => Atlas.redo(),
  tidy: () => tidy(),
  arrange: () => {
    measure();
    const cards = Atlas.board.cards, before = new Map(cards.map(c => [c.id, { x: c.x, y: c.y }]));
    arrange(null);
    // Put back and apply the moves, so undo has the old places to return to.
    const moves = cards.filter(c => before.get(c.id).x !== c.x || before.get(c.id).y !== c.y)
      .map(c => ({ cardId: c.id, x: c.x, y: c.y }));
    for (const c of cards) Object.assign(c, before.get(c.id));
    if (moves.length) Atlas.apply({ type: 'moveCards', moves }, { label: 'Arrange by arrows', reflow: false });
    positionAll();
    camera.fit(); flash('Arranged by arrows');
  },
  fit: () => camera.fit(),
  find: () => openFind(),
  zoomSelection: () => {
    const cards = actedOn();
    if (!cards.length) { flash('Select a card to zoom to'); return; }
    camera.fitTo(cards.map(c => rootCardId(c.id)).map(id => Atlas.card(id)).filter(Boolean), 2);
  },
  connect: () => startConnecting(),
  zoomIn: () => camera.zoomAt(innerWidth / 2, innerHeight / 2, 1.25) || flash('Zoomed in as far as it goes'),
  // At either end the button says so, rather than doing nothing (KOB-113).
  zoomOut: () => camera.zoomAt(innerWidth / 2, innerHeight / 2, 0.8) || flash('Zoomed out as far as it goes'),
  zoom100: () => camera.zoomAt(innerWidth / 2, innerHeight / 2, 1 / camera.z),
  newCard: () => {
    const mid = visibleCentre();
    const at = camera.toBoard(mid.x, mid.y);
    // In the middle of the view, but never on top of a card already there.
    measure();
    const x = at.x - DEFAULT_W / 2;
    const card = blankCard(x, clearY(x, at.y - 40));
    Atlas.apply({ type: 'createCard', parentId: null, card });
    camera.reveal(Atlas.card(card.id));
    typeIn(card.id);
  },
  /** From the tool rail: a new card holding one block, where you are looking. */
  add: (kind) => {
    const cmp = newComponent(kind);
    if ('text' in cmp && (kind === 'text' || kind === 'title' || kind === 'quote')) cmp.text = '';
    // A heading stands on the board by itself; everything else sits on a card.
    const bare = kind === 'title';
    const { x, y } = newCardPlace(DEFAULT_W);
    const card = blankCard(x, y);
    card.components = [cmp];
    if (bare) card.chrome = { ...card.chrome, background: false, border: false };
    Atlas.apply({ type: 'createCard', parentId: null, card }, { label: 'Add ' + (kind === 'text' ? 'note' : kind) });
    Atlas.select(card.id, cmp.id);
    // Under a card near the bottom of the view, the new one would be out of sight.
    camera.reveal(Atlas.card(card.id));
    if (kind === 'image') chooseImageFor(card.id, cmp.id);
    else if (kind === 'link') requestAnimationFrame(() =>
      document.querySelector(`#viewport [data-k="${CSS.escape(cmp.id)}"] input.urlin`)?.focus());
    else typeIn(card.id);
  },
  /** A shape with the caret in it, ready for its label (KOB-104). */
  addShape: (shape) => {
    if (typeof shape !== 'string' || !Object.hasOwn(SHAPE_SIZE, shape)) return;
    const [w, h] = SHAPE_SIZE[shape];
    const { x, y } = newCardPlace(w);
    const card = blankCard(x, y);
    card.width = { mode: 'fixed', value: w };
    card.height = { mode: 'fixed', value: h };
    card.chrome = { ...card.chrome, shape };
    Atlas.apply({ type: 'createCard', parentId: null, card }, { label: 'Add ' + shape });
    Atlas.select(card.id, card.components[0].id);
    camera.reveal(Atlas.card(card.id));
    typeIn(card.id);
  },
  shapes: () => openShapeMenu(),
  overview: () => Overview.toggle(),
  /* A template put on the open board (KOB-106), sent by the page's Insert template: fresh ids, so a board can
     hold one twice, placed to the right of everything there (where the view is, on an empty board), as one
     step to undo, then selected and shown so it can be moved as one. */
  insertTemplate: (tpl) => {
    if (window.READONLY || !Atlas.board || !Array.isArray(tpl?.cards) || !tpl.cards.length) return;
    measure();
    const ids = new Map();
    const rename = x => {
      const id = nid('c');
      ids.set(x.id, id);
      x.id = id; (x.components || []).forEach(k => k.id = nid('k')); (x.children || []).forEach(rename);
    };
    const cards = tpl.cards.map(c => { const copy = JSON.parse(JSON.stringify(c)); rename(copy); return copy; });
    const x0 = Math.min(...cards.map(c => c.x)), y0 = Math.min(...cards.map(c => c.y));
    const there = Atlas.board.cards;
    const mid = camera.toBoard(visibleCentre().x, visibleCentre().y);
    const at = there.length
      ? { x: Math.max(...there.map(c => c.x + (c._w || DEFAULT_W))) + 160, y: Math.min(...there.map(c => c.y)) }
      : { x: mid.x - 300, y: mid.y - 200 };
    for (const c of cards) { c.x = Math.round(c.x - x0 + at.x); c.y = Math.round(c.y - y0 + at.y); }
    const ops = cards.map(card => ({ type: 'createCard', parentId: null, card }));
    for (const a of tpl.arrows || []) {
      if (!ids.has(a.from?.cardId) || !ids.has(a.to?.cardId)) continue;
      ops.push({ type: 'createArrow', arrow: { ...JSON.parse(JSON.stringify(a)), id: nid('a'),
        from: { ...a.from, cardId: ids.get(a.from.cardId) }, to: { ...a.to, cardId: ids.get(a.to.cardId) } } });
    }
    Atlas.apply({ type: 'batch', ops }, { label: `Insert ${String(tpl.name || 'template').slice(0, 60)}` });
    Atlas.pick(cards.map(c => c.id));
    measure();
    camera.fitTo(cards.map(c => Atlas.card(c.id)).filter(Boolean), 1);
  },
  /* Duplicating several cards copies the arrows between them too, so a group comes
     out wired the way it went in. The copies are what is selected afterwards. */
  duplicate: () => {
    const cards = actedOn();
    if (!cards.length) return;
    const ids = new Map();
    const rename = x => {
      const id = nid('c');
      ids.set(x.id, id);
      x.id = id; x.components.forEach(k => k.id = nid('k')); x.children.forEach(rename);
    };
    const ops = cards.map(c => {
      const copy = JSON.parse(JSON.stringify(c));
      rename(copy); copy.x += 30; copy.y += 30;
      return { type: 'createCard', parentId: null, card: copy };
    });
    for (const a of Atlas.board.arrows || []) {
      if (ids.has(a.from.cardId) && ids.has(a.to.cardId)) {
        ops.push({ type: 'createArrow', arrow: { ...JSON.parse(JSON.stringify(a)), id: nid('a'),
          from: { ...a.from, cardId: ids.get(a.from.cardId) }, to: { ...a.to, cardId: ids.get(a.to.cardId) } } });
      }
    }
    if (ops.length === 1) { Atlas.apply(ops[0], { label: 'Duplicate card' }); return; }
    Atlas.apply({ type: 'batch', ops }, { label: cards.length === 1 ? 'Duplicate card' : `Duplicate ${cards.length} cards` });
    Atlas.pick(ops.filter(o => o.type === 'createCard').map(o => o.card.id));
  },
  deleteCard: () => deleteCards(actedOn()),
  frame: () => frameSelection(),
  /** The threads on the one selected card, beside the board. */
  comment: () => {
    const cards = actedOn();
    if (cards.length !== 1) { flash('Select one card to comment on it'); return; }
    showComments(cards[0].id);
  },
  /** Turn the selected arrow round, as one undo step, and keep it selected. */
  // Name what an arrow means (KOB-103): the label field in the inspector's Arrow panel.
  labelArrow: () => {
    if (!Atlas.sel.arrowId) return;
    tab = 'selection';
    setSidebar(false);
    drawSidebar();
    document.getElementById('arrowLabel')?.focus();
  },
  reverseArrow: () => {
    const a = (Atlas.board.arrows || []).find(x => x.id === Atlas.sel.arrowId);
    if (!a) return;
    const id = nid('a');
    Atlas.apply({ type: 'batch', ops: [
      { type: 'deleteArrow', arrowId: a.id },
      { type: 'createArrow', arrow: { ...JSON.parse(JSON.stringify(a)), id, from: a.to, to: a.from } },
    ] }, { label: 'Reverse arrow' });
    Atlas.sel = { cardId: null, cmpId: null, arrowId: id };
    Atlas.emit();
  },
  selectAll: () => Atlas.pick(Atlas.board.cards.map(c => c.id)),
  delete: () => {
    if (Atlas.picked.size) { deleteCards(actedOn()); return; }
    if (Atlas.sel.arrowId) { Atlas.apply({ type: 'deleteArrow', arrowId: Atlas.sel.arrowId }); return; }
    const c = Atlas.sc, k = Atlas.sk;
    if (k) Atlas.apply({ type: 'removeComponent', cardId: c.id, cmpId: k.id });
    else if (c) Atlas.apply({ type: 'deleteCard', cardId: c.id });
  },
};

/** The cards a command acts on: the ones picked together, or the selected card. */
function actedOn() {
  if (Atlas.picked.size) return [...Atlas.picked].map(id => Atlas.card(id)).filter(Boolean);
  return Atlas.sc ? [Atlas.sc] : [];
}

/** Delete cards as one undo step. */
function deleteCards(cards) {
  if (!cards.length) return;
  if (cards.length === 1) { Atlas.apply({ type: 'deleteCard', cardId: cards[0].id }); return; }
  Atlas.apply({ type: 'batch', ops: cards.map(c => ({ type: 'deleteCard', cardId: c.id })) },
              { label: `Delete ${cards.length} cards` });
}

/** The card on the board itself that holds this one, which may be the card. */
function rootCardId(id) {
  let f = Atlas.find(id);
  while (f?.parent) f = Atlas.find(f.parent.id);
  return f?.card.id ?? null;
}

// ---------------------------------------------------------------- editing

/* What is being typed, held as a value rather than as the element holding it.
 *
 * This used to be a reference to the contenteditable node, and commitEdit began
 * by checking the node was still in the document. Every selection change rebuilds
 * the whole viewport, so any render between a keystroke and the commit detached
 * that node and the commit silently returned — the typing was gone and the card
 * snapped back to whatever the model still said. Clicking from one piece of text
 * straight into another did it every time, because a contenteditable target skips
 * the commit on pointerdown and then the selection change renders.
 *
 * Reading the text out at input time instead means the edit no longer depends on
 * the DOM outliving it. */
let pending = null;   // { cardId, cmpId, field, text, marks?, base? }

/* The text each editable last showed: where it was drawn from, then what it last wrote.
   A card being written in is not redrawn, so words someone else adds meanwhile are in
   the model but not on screen. An edit says what it started from, and the model merges
   it with theirs rather than writing the screen over them (KOB-101). */
const shownText = new WeakMap();
document.addEventListener('focusin', e => {
  const ed = e.target;
  if (ed?.isContentEditable && ed.dataset?.edit && !shownText.has(ed)) shownText.set(ed, readEditable(ed));
});

/* Every change to a list's lines goes through here.
 *
 * The text lives in `items` so editing, sizing, presenting and the agent API all
 * treat a checklist exactly like a bullet list, and the ticks ride alongside in
 * `done`. Two arrays that must stay the same length is a standing invitation to
 * drift, so nothing else is allowed to add or remove a line.
 *
 * Both kinds come through here. Enter used to open a new line on a checklist and
 * do nothing on a bullet list, where it fell through to the browser instead and
 * put a bare line break inside the bullet you were on — a second line with no dot
 * against it, and no way to get one. They are the same list with different
 * furniture, so they get the same keys. */
const LIST_KINDS = new Set(['bullets', 'checklist']);

function editList(cardId, cmpId, change) {
  const k = Atlas.component(cardId, cmpId);
  if (!k) return null;
  const ticks = k.kind === 'checklist';
  const items = [...(k.items || [])];
  const done = items.map((_, i) => !!(k.done || [])[i]);   // normalise length first

  const at = change.at;
  if (change.op === 'tick') done[at] = !done[at];
  else if (change.op === 'split') { items.splice(at, 1, change.before, change.after); done.splice(at + 1, 0, false); }
  else if (change.op === 'remove') {
    if (items.length <= 1) return null;                    // never leave an empty list
    items.splice(at, 1); done.splice(at, 1);
  }

  // A bullet list has no ticks, and should not acquire a `done` array by being edited.
  const patch = ticks ? { items, done } : { items };
  Atlas.apply({ type: 'patchComponent', cardId, cmpId, patch },
              { label: change.op === 'tick' ? 'Tick' : change.op === 'remove' ? 'Remove line' : 'Add line' });
  return { items, done };
}

/** Put the caret in a list line, once the card has re-rendered. */
function focusListLine(cardId, cmpId, i, atStart = false) {
  setTimeout(() => {
    const el = cardElement(cardId)?.querySelector(`[data-k="${cmpId}"] [data-edit="items.${i}"]`);
    if (!el) return;
    el.focus();
    const r = document.createRange(); r.selectNodeContents(el); r.collapse(atStart);
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
  });
}

/* What the writer actually typed.
 *
 * innerText, not textContent. A blank line between two paragraphs is a <br> or a
 * wrapping <div> in the DOM, and textContent cannot see either: it welds the two
 * paragraphs together with nothing between them, so "…time to do that." and "even
 * if i make videos" came back as "that.even if i make videos". innerText reads the
 * text as it is laid out, breaks included.
 *
 * A contenteditable also writes &nbsp; for spaces it wants to keep, which look
 * identical on screen and sort, search and wrap differently. They are spaces. */
function readEditable(ed) {
  return ed.innerText.replace(/\u00a0/g, ' ').replace(/\n+$/, '');
}

/* Bold, italic and underline (KOB-92). The words stay plain in `text`, which search,
 * agents and exports read; `marks` lists the styled ranges beside them, with a
 * fingerprint of the text they were made for. When something else rewrites the text
 * (an agent, another person's merge) the fingerprint no longer matches and the card
 * shows the words plain rather than styling the wrong ones. */
const MARK_TAGS = { b: 'b', i: 'i', u: 'u' };
/** Fields that keep marks: the one text field of these kinds. Code stays plain. */
const markable = (k, field) => field === 'text' && ['title', 'headline', 'text', 'quote'].includes(k?.kind);

/** FNV-1a of the text, in base 36: enough to tell the text marks were made for. */
function textPrint(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h.toString(36);
}

/** The styled ranges of an editable, against `text` as readEditable gives it. */
function readMarks(ed, text) {
  const ranges = [];
  const walk = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
  let at = 0;
  for (let n = walk.nextNode(); n; n = walk.nextNode()) {
    const data = n.data.replace(/\u00a0/g, ' ');
    if (!data) continue;
    const from = text.indexOf(data, at);
    if (from < 0) continue;
    at = from + data.length;
    const tags = new Set();
    for (let el = n.parentElement; el && el !== ed; el = el.parentElement) {
      const t = el.tagName, st = el.style;
      if (t === 'B' || t === 'STRONG' || +st.fontWeight >= 600 || st.fontWeight === 'bold') tags.add('b');
      if (t === 'I' || t === 'EM' || st.fontStyle === 'italic') tags.add('i');
      if (t === 'U' || st.textDecorationLine?.includes('underline') || st.textDecoration?.includes('underline')) tags.add('u');
    }
    for (const tag of tags) {
      // A styled run split over two text nodes is one range.
      let last = null;
      for (const r of ranges) if (r[2] === tag) last = r;
      if (last && last[1] === from) last[1] = at;
      else ranges.push([from, at, tag]);
    }
  }
  return ranges.length ? { h: textPrint(text), r: ranges } : undefined;
}

/** The text of a markable field as HTML, styled where its marks still fit it. */
function markedHTML(k) {
  const text = k.text || '';
  const m = k.marks;
  if (!m || m.h !== textPrint(text) || !Array.isArray(m.r)) return esc(text);
  const cuts = new Set([0, text.length]);
  const ranges = m.r.filter(r => Array.isArray(r) && Object.hasOwn(MARK_TAGS, r[2]) && r[0] >= 0 && r[1] <= text.length && r[0] < r[1]);
  for (const [a, b] of ranges) { cuts.add(a); cuts.add(b); }
  const at = [...cuts].sort((x, y) => x - y);
  let out = '';
  for (let i = 0; i < at.length - 1; i++) {
    const a = at[i], b = at[i + 1];
    const tags = ['b', 'i', 'u'].filter(t => ranges.some(r => r[2] === t && r[0] <= a && r[1] >= b));
    out += tags.map(t => `<${t}>`).join('') + esc(text.slice(a, b)) + tags.reverse().map(t => `</${t}>`).join('');
  }
  return out;
}

/* Keeping the caret across a rebuild.
 *
 * Every redraw replaces the whole viewport, so the element being typed into is a
 * different object afterwards and the caret is gone with the old one. Anything
 * that redraws mid-sentence — selecting a component, a swatch, an agent writing —
 * therefore used to drop you out of the text, and the rest of what you typed went
 * to the canvas as shortcuts. A character offset is the one description of a caret
 * that survives its element being thrown away. */
/** Where the selection in an editable starts and ends, as character offsets. */
function caretOffset(el) {
  const sel = getSelection();
  if (!sel || !sel.rangeCount) return null;
  const r = sel.getRangeAt(0);
  if (!el.contains(r.startContainer) || !el.contains(r.endContainer)) return null;
  const pre = r.cloneRange();
  pre.selectNodeContents(el);
  pre.setEnd(r.startContainer, r.startOffset);
  const start = pre.toString().length;
  return { start, end: start + r.toString().length };
}

function textPoint(el, offset) {
  const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let seen = 0;
  while (walk.nextNode()) {
    const len = walk.currentNode.nodeValue.length;
    if (seen + len >= offset) return [walk.currentNode, offset - seen];
    seen += len;
  }
  return null;
}

/** Put the selection back in an editable: a caret, or the words that were highlighted. */
function putCaret(el, start, end = start) {
  const r = document.createRange();
  const a = textPoint(el, start), b = end === start ? a : textPoint(el, end);
  if (a) r.setStart(a[0], Math.min(a[1], a[0].nodeValue.length));
  else { r.selectNodeContents(el); r.collapse(false); }
  if (a && b) r.setEnd(b[0], Math.min(b[1], b[0].nodeValue.length));
  else r.collapse(true);
  const sel = getSelection();
  sel.removeAllRanges(); sel.addRange(r);
}

/* The caret typeIn could not place at once: the card was not drawn yet. The first
 * character typed places it then, before any shortcut sees it, and lands in the
 * card it was meant for (F36). */
let caretDue = null;

/* Put the caret at the end of a card's writing: the piece given, when it is one,
 * or else the card's first. Says whether the card has any writing to go to.
 *
 * Making a card and being able to write in it are one intention. Needing a
 * second key between them (select the card, press Enter, then type over what the
 * card came with) is three of the steps this app was accused of having.
 *
 * It is placed now, not after the press that asked for it. The render is done
 * by the time this runs, and a double-click that calls this cancels its own
 * press (ownPress in wire), so the browser does not move the focus after it. A
 * caret left for a timeout came after keys typed at once, and those keys ran as
 * board shortcuts. */
function typeIn(cardId, cmpId) {
  const card = Atlas.card(cardId);
  if (!card) return false;
  const texts = allCmps(card).map(x => x.cmp).filter(x => isTextKind(x.kind));
  const first = texts.find(x => x.id === cmpId) ?? texts[0];
  if (!first) return false;
  Atlas.select(cardId, first.id);
  const due = { cardId, cmpId: first.id };
  if (!placeCaret(due)) caretDue = due;
  return true;
}

function placeCaret(due) {
  caretDue = null;
  // A card that has lost the selection since does not take the caret back.
  if (Atlas.sel.cardId !== due.cardId || Atlas.sel.cmpId !== due.cmpId) return false;
  const el = cardElement(due.cardId)?.querySelector(`[data-k="${due.cmpId}"] [contenteditable]`);
  if (!el) return false;
  el.focus({ preventScroll: true });
  const r = document.createRange();
  r.selectNodeContents(el); r.collapse(false);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
  return true;
}

/* A character typed while the caret is still on its way. Moving focus in
   keydown sends the character to the new focus, so it goes into the card's text.
   Space is left alone: held, it pans. */
function caretFirst(e) {
  if (!caretDue || e.metaKey || e.ctrlKey || e.altKey) return false;
  if (e.isComposing || e.keyCode === 229 || e.key.length !== 1 || e.key === ' ') return false;
  return placeCaret(caretDue);
}

/* The middle of the canvas you can actually see.
 *
 * The rail covers the left of the window and the sidebar covers the right, so
 * the middle of the window is not the middle of anything. A new card put there
 * lands off to one side of where you are looking, or under the panel. */
function visibleCentre() {
  const side = document.getElementById('side');
  const right = innerWidth - (side.classList.contains('hidden') ? 0 : side.offsetWidth);
  return { x: (railInset() + right) / 2, y: innerHeight / 2 };
}

/** Where a new card goes: under the card you are on, like the next line in a document, otherwise in the
 *  middle of the view. Either way, never on top of another card. */
function newCardPlace(w) {
  measure();
  const from = Atlas.sc && Atlas.board.cards.includes(Atlas.sc) ? Atlas.sc : null;
  const mid = camera.toBoard(visibleCentre().x, visibleCentre().y);
  const x = from ? from.x : mid.x - w / 2;
  const y = from ? from.y + (from._h || 120) + 24 : mid.y - 40;
  return { x, y: clearY(x, y) };
}

/* Two buttons of the tool bar open a short menu above them: Shape, a menu of shapes (KOB-104), and More, the
   tools a phone's tool bar has no room for. Arrow keys move through it, Enter or a click adds one, and Esc or a
   click elsewhere closes it. */
const shapeMenuParts = () => [document.getElementById('shapeBtn'), document.getElementById('shapeMenu')];
const moreMenuParts = () => [document.getElementById('moreBtn'), document.getElementById('moreMenu')];
function openToolMenu([btn, menu]) {
  if (!btn || !menu || window.READONLY) return;
  if (!menu.hidden) { closeToolMenu([btn, menu]); return; }
  const r = btn.getBoundingClientRect();
  menu.hidden = false;
  // The bar runs along the bottom, so the menu opens above its button.
  menu.style.left = Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8)) + 'px';
  menu.style.top = (r.top - menu.offsetHeight - 8) + 'px';
  btn.setAttribute('aria-expanded', 'true');
  menu.querySelector('[role="menuitem"]')?.focus();
}
function closeToolMenu([btn, menu], refocus = true) {
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  btn?.setAttribute('aria-expanded', 'false');
  if (refocus) btn?.focus();
}
function wireToolMenu(parts, pick) {
  const [btn, menu] = parts;
  if (!btn || !menu) return;
  btn.onclick = () => openToolMenu(parts);
  menu.querySelectorAll('[role="menuitem"]').forEach(b => b.onclick = () => {
    closeToolMenu(parts, false);
    pick(b);
  });
  menu.addEventListener('keydown', (e) => {
    const items = [...menu.querySelectorAll('[role="menuitem"]')];
    const at = items.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeToolMenu(parts); }
    else if (e.key === 'ArrowDown' || e.key === 'ArrowRight') { e.preventDefault(); items[(at + 1) % items.length].focus(); }
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') { e.preventDefault(); items[(at - 1 + items.length) % items.length].focus(); }
    else if (e.key === 'Tab') closeToolMenu(parts, false);
  });
  addEventListener('pointerdown', (e) => {
    if (!menu.hidden && !menu.contains(e.target) && !btn.contains(e.target)) closeToolMenu(parts, false);
  }, true);
}
const openShapeMenu = () => openToolMenu(shapeMenuParts());
function wireToolMenus() {
  wireToolMenu(shapeMenuParts(), b => MENU.addShape(b.dataset.shapeAdd));
  wireToolMenu(moreMenuParts(), b => MENU.add(b.dataset.moreAdd));
}

/** A card holding one empty line, ready to be written in. */
function blankCard(bx, by) {
  return newCard({ x: Math.round(bx), y: Math.round(by),
                   components: [{ ...newComponent('text'), text: '' }] });
}

/** Describe the caret so it can be found again once the DOM is rebuilt. */
function editingCaret() {
  const el = document.activeElement;
  if (!el || !el.hasAttribute?.('contenteditable')) return null;
  const cardEl = el.closest('[data-c]'), cmpEl = el.closest('[data-k]');
  if (!cardEl || !cmpEl || !el.dataset.edit) return null;
  return { el, cardId: cardEl.dataset.c, cmpId: cmpEl.dataset.k,
           field: el.dataset.edit, offset: caretOffset(el), text: el.textContent };
}

/* Where a caret at `at` in `before` is in `after`: it stays with the words around it.
   Someone else's words merged in ahead of the caret would otherwise pull it back,
   and the next letters typed would land in the middle of the sentence (KOB-101). */
function followText(before, after, at) {
  let p = 0;
  while (p < before.length && p < after.length && before[p] === after[p]) p++;
  if (at <= p) return at;
  let s = 0;
  while (s < before.length - p && s < after.length - p && before[before.length - 1 - s] === after[after.length - 1 - s]) s++;
  return at >= before.length - s ? after.length - (before.length - at) : after.length - s;
}

/* Drop the caret where a click landed, after the card was rebuilt under it.
 *
 * Clicking straight from one piece of text into another selects the component,
 * which rebuilds the card — so the element the browser was about to put the caret
 * into is gone before it gets there, and the click lands on nothing. The point on
 * screen is still meaningful though, so the caret is placed from that instead. */
function caretFromPoint(x, y) {
  /* After this press, not during it: the browser finishes its own focus handling
     once the handler returns, and that lands on the element the rebuild just threw
     away — putting focus on the body and taking ours with it.
     A timeout rather than a frame, because a window that is not drawing does not
     get frames, and losing the caret in a background window is a real way to lose
     what someone then types. */
  setTimeout(() => {
    const ed = document.elementFromPoint(x, y)?.closest?.('[contenteditable]');
    if (!ed) return;
    ed.focus({ preventScroll: true });
    const r = document.caretRangeFromPoint?.(x, y);
    if (!r || !ed.contains(r.startContainer)) return;
    const sel = getSelection();
    sel.removeAllRanges(); sel.addRange(r);
  });
}

function restoreCaret(c) {
  if (!c) return;
  const el = cardElement(c.cardId)?.querySelector(`[data-k="${c.cmpId}"] [data-edit="${c.field}"]`);
  if (!el || !el.hasAttribute('contenteditable')) return;
  // The same element still has the focus: the selection is untouched, leave it be.
  if (el === c.el && document.activeElement === el) return;
  el.focus({ preventScroll: true });
  if (!c.offset) return;
  const now = el.textContent;
  putCaret(el, followText(c.text, now, c.offset.start), followText(c.text, now, c.offset.end));
}

/** Note what is in an editable, so the value outlives the element holding it. */
function noteEdit(ed) {
  const cardEl = ed.closest('[data-c]'), cmpEl = ed.closest('[data-k]');
  if (!cardEl || !cmpEl || !ed.dataset.edit) return;
  pending = {
    cardId: cardEl.dataset.c,
    cmpId:  cmpEl.dataset.k,
    field:  ed.dataset.edit,
    text:   readEditable(ed),
    base:   shownText.get(ed),
  };
  if (markable(Atlas.component(pending.cardId, pending.cmpId), pending.field)) pending.marks = readMarks(ed, pending.text) ?? null;
  // Keep the model level with the screen while the writing is still going on. A
  // redraw can be provoked by anything — a click on a swatch, an agent, a card
  // growing — and if the model were still a keystroke behind, that redraw would
  // rebuild the card from stale text and the letters would vanish as they were
  // typed. Quietly, because the screen is already right.
  writeEdit(pending, { quiet: true, coalesce: 'text:' + pending.cmpId });
  // Written: what is left to commit starts from here, or it would be written twice.
  shownText.set(ed, pending.text);
  pending.base = pending.text;
}

/** Put a noted edit into the model. Returns true if anything actually changed. */
function writeEdit(p, opts = {}) {
  const k = Atlas.component(p.cardId, p.cmpId);
  if (!k) return false;
  const { cardId, cmpId, field, text } = p;
  const o = { label: 'Edit text', ...opts };

  if (field.startsWith('items.')) {
    const i = +field.split('.')[1];
    if (!k.items || k.items[i] === text) return false;
    const items = [...k.items]; items[i] = text;
    Atlas.apply({ type: 'patchComponent', cardId, cmpId, patch: { items } }, o);
    return true;
  }
  // Unchanged since the editor last wrote: the model may hold others' words, which stay.
  const from = typeof p.base === 'string' ? p.base : k[field];
  const same = k[field] === text || from === text;
  const base = typeof from === 'string' ? { base: { [field]: from } } : {};
  if (p.marks !== undefined) {
    // null: no marks now. Written as `unset`, so removing the last bold survives a reload.
    const marks = p.marks ?? undefined;
    if (same && sameValue(k.marks, marks)) return false;
    Atlas.apply(unsetting({ type: 'patchComponent', cardId, cmpId, patch: { [field]: text, marks }, ...base }), o);
  } else {
    if (same) return false;
    Atlas.apply({ type: 'patchComponent', cardId, cmpId, patch: { [field]: text }, ...base }, o);
  }
  return true;
}

/** Stop writing in a card or field on the board: its blur saves what was written (commitEdit). */
function leaveText() {
  const a = document.activeElement;
  if (a && (a.isContentEditable || a.matches?.('input, textarea'))) a.blur();
}

/* The caret has left, or is about to. Settle the text and let the board redraw.
 *
 * Typing has already written the value, so most of the time there is nothing left
 * to do and nothing is redrawn — which is what keeps clicking between two pieces
 * of text from flickering. */
function commitEdit() {
  const p = pending; pending = null;
  if (!p) return;
  if (writeEdit(p)) return;
  // Written quietly while typing, so the card has grown without the board
  // hearing about it. Let it settle now.
  pendingReflow = true;
  Atlas.emit();
}

// ---------------------------------------------------------------- interaction

let spaceHeld = false;

const cardElOf = e => e.target.closest('[data-c]');

/** Whether a toggle or accordion shows its contents. A viewer's own choice (made
 *  when they cannot change the board) wins over the saved state. */
function openState(k) {
  return Atlas.viewOpen.has(k.id) ? Atlas.viewOpen.get(k.id) : !!k.open;
}

/* Expanding is how you read a board, so it is never an edit for a viewer who cannot
   change it. Such a viewer expands it for themselves; an editor's choice is saved. */
function toggleOpen(cardId, k, label) {
  const next = !openState(k);
  if (window.READONLY) { Atlas.viewOpen.set(k.id, next); Atlas.emit(); return; }
  Atlas.viewOpen.delete(k.id);
  Atlas.apply({ type: 'patchComponent', cardId, cmpId: k.id, patch: { open: next } }, { label });
}

/** A tap that landed on a toggle or accordion header opens it. */
function openTapped(el) {
  // A phone reads a board: a tap on a link's preview opens the page, one on a board link opens that board.
  const page = el?.closest?.('.cmp.link')?.querySelector('a.openlink[href]');
  if (page) { window.open(page.href, '_blank', 'noopener,noreferrer'); return true; }
  const goBoard = el?.closest?.('[data-goboard]');
  if (goBoard?.dataset.goboard) {
    const target = UI.lib.index.find(b => b.id === goBoard.dataset.goboard);
    if (target) UI.go('board', { path: target.path });
    else flash('That canvas is no longer in the library');
    return true;
  }
  const tog = el?.closest?.('[data-toggle]');
  const acc = el?.closest?.('[data-acc]');
  const cardEl = el?.closest?.('[data-c]');
  if (!cardEl || !(tog || acc)) return false;
  if (acc && el.hasAttribute('contenteditable')) return false;
  const k = Atlas.component(cardEl.dataset.c, (tog || acc).dataset[tog ? 'toggle' : 'acc']);
  if (k) toggleOpen(cardEl.dataset.c, k, tog ? 'Toggle' : 'Toggle accordion');
  return !!k;
}

/* A tap on a phone (KOB-89). Swipes and pinches only ever move the camera; a tap
   opens links and toggles, and where the person may edit it selects a card, and a
   tap on the selected card's text starts writing there with the phone's keyboard.
   A tap on empty canvas stops writing and clears the selection. */
function tapped(el, x, y) {
  if (openTapped(el)) return;
  const cardEl = el?.closest?.('[data-c]');
  // On a board you can only view, a tap selects a card (to comment on it, and so others see where you are).
  if (window.READONLY) { Atlas.select(cardEl ? rootCardId(cardEl.dataset.c) : null, null); return; }
  const writing = document.activeElement?.isContentEditable ? document.activeElement : null;
  if (!cardEl) { writing?.blur(); Atlas.select(null, null); return; }
  const top = rootCardId(cardEl.dataset.c);
  const chosen = Atlas.sc && (Atlas.sc.id === top || Atlas.sc.id === cardEl.dataset.c);
  if (chosen && el.closest('[contenteditable]')) {
    const cmpEl = el.closest('[data-k]');
    if (cmpEl && Atlas.sel.cmpId !== cmpEl.dataset.k) Atlas.select(cardEl.dataset.c, cmpEl.dataset.k);
    // Focus now, inside the tap, or a phone does not raise its keyboard; the caret follows.
    document.elementFromPoint(x, y)?.closest?.('[contenteditable]')?.focus({ preventScroll: true });
    caretFromPoint(x, y);
    return;
  }
  if (writing && !cardEl.contains(writing)) writing.blur();
  if (!chosen) Atlas.select(top, null);
}

/** Point a link part at an address: fetch its preview once, and show it. */
async function setLink(cardId, cmpId, raw) {
  let text = String(raw || '').trim();
  if (!text) return;
  if (!/^[a-z][a-z0-9+.-]*:/i.test(text)) text = 'https://' + text;
  const url = Safe.url(text);
  if (!url) { flash('That is not a web address'); return; }
  flash('Fetching preview…');
  let host = '';
  try { host = new URL(url).host; } catch {}
  let meta = { title: host || url, description: '', host, url };
  try { meta = { ...meta, ...((await Store.linkPreview(url)) || {}), url }; } catch {}
  if (!Atlas.component(cardId, cmpId)) return;
  const { title, description, host: h, image } = meta;
  Atlas.apply({ type: 'patchComponent', cardId, cmpId,
    patch: { url, title: title || h || url, description: description || '', host: h || host, image: image || '' } },
    { label: 'Link address' });
}

/* The controls on a card: toggles, ticks, the add-a-part buttons, the image picker,
   a part's remove button. A press works them (see the pointerdown handler for why
   it is the press and not the click), and so does a click from the keyboard, which
   comes with no press before it. Returns whether `t` was one of them. */
function pressCardControl(t, cardEl) {
  const open = t.closest('a.openlink[href]');
  if (open) { window.open(open.href, '_blank', 'noopener,noreferrer'); return true; }
  /* Toggles and accordions open on press, like every other control here.
     They used to be handled on click, which never arrived: pressing one
     selects the card, selecting re-renders it, and the button that was
     pressed no longer exists by the time the click would have landed on it.
     Every other control on this card is already handled on pointerdown for
     the same reason; these two were the ones left behind. */
  const tog = t.closest('[data-toggle]');
  if (tog && cardEl) {
    const k = Atlas.component(cardEl.dataset.c, tog.dataset.toggle);
    if (k) toggleOpen(cardEl.dataset.c, k, 'Toggle');
    return true;
  }
  const acc = t.closest('[data-acc]');
  if (acc && cardEl && !t.hasAttribute('contenteditable')) {
    const k = Atlas.component(cardEl.dataset.c, acc.dataset.acc);
    if (k) toggleOpen(cardEl.dataset.c, k, 'Toggle accordion');
    return true;
  }

  // An empty toggle had nothing in it to put a caret in, so there was no way to
  // write the first line except through the sidebar. Its empty state says so and
  // makes the line.
  const fill = t.closest('[data-fill]');
  if (fill && cardEl) {
    Atlas.apply({ type: 'addComponent', cardId: cardEl.dataset.c,
                  parentCmpId: fill.dataset.fill, component: newComponent('text') },
                { label: 'Add component' });
    return true;
  }

  const pick = t.closest('[data-pickimage]');
  if (pick && cardEl) {
    chooseImageFor(cardEl.dataset.c, pick.dataset.pickimage);
    return true;
  }
  const mkWidget = t.closest('[data-newwidget]');
  if (mkWidget && cardEl) {
    Atlas.select(cardEl.dataset.c, mkWidget.dataset.newwidget);
    MENU.newWidget();
    return true;
  }

  if (t.closest('[data-add]')) {
    const kind = t.closest('[data-add]').dataset.add;
    // With a component inside a toggle selected, new components land in that
    // toggle rather than at the bottom of the card.
    const sel = Atlas.sk;
    let parentCmpId = null;
    if (sel) {
      const card = Atlas.card(cardEl.dataset.c);
      if (sel.kind === 'toggle') parentCmpId = sel.id;
      else {
        const owner = allCmps(card).find(x => x.cmp.children?.some(ch => ch.id === sel.id));
        if (owner) parentCmpId = owner.cmp.id;
      }
    }
    Atlas.apply({ type: 'addComponent', cardId: cardEl.dataset.c, parentCmpId, component: newComponent(kind) });
    return true;
  }
  /* Remove a part of a card.
   *
   * There used to be a guard above this that bailed out of pointerdown on any
   * element carrying data-act. Inside a card the only such element is this
   * button, so the guard protected nothing and did exactly one thing: it
   * returned before the remove could run, which is why the cross did nothing
   * at all. Sidebar and status-bar controls never reach here — the top of this
   * handler already returns for those. */
  // Ticking happens on pointerdown, next to every other control on a card:
  // pressing one selects the card, selecting re-renders it, and a click would
  // land on a button that no longer exists.
  const tick = t.closest('[data-tick]');
  if (tick && cardEl) {
    const [cmpId, i] = tick.dataset.tick.split('.');
    editList(cardEl.dataset.c, cmpId, { op: 'tick', at: +i });
    return true;
  }

  const rm = t.closest('.grip button[data-act="rm"]');
  if (rm && cardEl) {
    const cmp = t.closest('[data-k]');
    if (cmp) Atlas.apply({ type: 'removeComponent', cardId: cardEl.dataset.c, cmpId: cmp.dataset.k });
    return true;
  }
  return false;
}

function wire() {
  const stage = document.getElementById('stage');
  let mode = null, sx = 0, sy = 0, start = null, target = null;
  // Every card's position when the drag began, so the whole displacement undoes
  // as one step rather than leaving the shoved cards where they landed.
  let startPositions = new Map();
  // The cards picked up together, when several are dragged at once.
  let group = new Set();
  // Which way each neighbour agreed to yield, held for the length of the drag.
  let pushAxis = new Map();
  let pushedNow = new Set();
  let dragCmp = null;
  let box = null;            // the selection box being drawn: { x, y, base, hits, el }

  // On a phone, touch gestures move the camera and never move cards. A tap selects and edits (`tapped`).
  const fingers = new Map();
  let gesture = null;
  const beginGesture = () => {
    const points = [...fingers.values()];
    if (!points.length) { gesture = null; mode = null; return; }
    const [a, b = a] = points;
    gesture = { x: camera.x, y: camera.y, z: camera.z,
      mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2,
      distance: Math.hypot(a.x - b.x, a.y - b.y) };
    mode = 'touch';
  };
  /* A tap is one finger that lifts without moving. It is recognised here, because the
     touch branch below returns before the mouse logic runs. */
  const taps = new Map();
  // Keep the add row clear until the drop has found its card. Capture ends on release or cancellation.
  stage.addEventListener('lostpointercapture', () => stage.classList.remove('connecting'));
  stage.addEventListener('pointercancel', e => {
    typeDue = null;
    if (box) { box.el?.remove(); box = null; mode = null; }
    taps.delete(e.pointerId);
    if (fingers.delete(e.pointerId)) beginGesture();
  });

  /* How many presses in a row this one is. Safari puts it on the pointer event;
     Chrome always says 0, which left double-click doing nothing there. Only a double
     means anything, so a press after one starts a new count: counted on, a second
     double-click soon after the first, in the same place, was presses 3 and 4 and
     made no card (KOB-79). */
  let lastPress = { t: -1e9, x: 0, y: 0, n: 0 };
  const pressCount = e => {
    const near = Math.hypot(e.clientX - lastPress.x, e.clientY - lastPress.y) < 6;
    const n = e.detail || (near && e.timeStamp - lastPress.t < 450 && lastPress.n === 1 ? 2 : 1);
    lastPress = { t: e.timeStamp, x: e.clientX, y: e.clientY, n };
    return n;
  };

  /* A press that puts the caret somewhere itself (a double-click that makes a card,
     or that writes in one as it lifts) is cancelled, so the browser does not move the focus to
     where it landed, or select a word there, once the handler returns. Cancelling the
     pointerdown does that in Chrome and Safari. The mousedown is cancelled too, for a
     browser that still sends one. */
  let ownPress = false;
  addEventListener('mousedown', e => { if (ownPress) { ownPress = false; e.preventDefault(); } }, true);
  // A browser that sends no mousedown after a cancelled pointerdown sends the pointerup: the press ends there.
  addEventListener('pointerup', () => { ownPress = false; }, true);

  // The card a double-click on it will put the caret in, once the press lifts where it began.
  let typeDue = null;

  stage.addEventListener('pointerdown', e => {
    ownPress = false;
    typeDue = null;
    if (!onBoard()) return;
    // A frame's name is a button of its own, and the field that renames it is for typing in.
    // So is a card's comment badge.
    if (e.target.closest('#frames .framename, #frames .frameinput, #talk .talk')) { commitEdit(); return; }
    const presses = e.pointerType === 'touch' ? 1 : pressCount(e);
    if (e.pointerType === 'touch' && matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      // A second finger means a gesture, not a tap.
      if (fingers.size) taps.clear();
      else taps.set(e.pointerId, { x: e.clientX, y: e.clientY, target: e.target });
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      stage.setPointerCapture(e.pointerId);
      beginGesture();
      return;
    }
    if (e.target.closest('#side, #status, #toggleSide')) return;
    if (connecting) {
      e.preventDefault();
      const hit = cardElOf(e);
      if (hit) finishConnecting(rootCardId(hit.dataset.c)); else stopConnecting();
      return;
    }
    if (!e.target.hasAttribute('contenteditable')) commitEdit();

    /* Space, the middle button and the right button all pan, from anywhere, as in
       every other canvas tool: the left button on empty canvas draws a selection box.
       Right-clicking into text being written keeps the browser's own menu. */
    const panButton = e.button === 1 || (e.button === 2 && !e.target.hasAttribute('contenteditable'));
    if (spaceHeld || panButton) {
      if (panButton) { e.preventDefault(); stage.classList.add('panning'); }
      mode = 'pan'; start = { x: camera.x, y: camera.y };
      sx = e.clientX; sy = e.clientY;
      stage.setPointerCapture(e.pointerId);
      return;
    }

    const handle = e.target.closest('[data-dragcmp]');
    if (handle && cardElOf(e)) {
      dragCmp = { cardId: cardElOf(e).dataset.c, cmpId: handle.dataset.dragcmp };
      dragCmpState = dragCmp;
      mode = 'cmpdrag';
      sx = e.clientX; sy = e.clientY;
      stage.setPointerCapture(e.pointerId);
      return;
    }

    const dot = e.target.closest('[data-dot]');
    const rz = e.target.closest('[data-rz]');
    const cardEl = e.target.closest('[data-c]');
    sx = e.clientX; sy = e.clientY;

    if (dot && Atlas.sc) {
      target = Atlas.sc;
      mode = 'connect';
      stage.setPointerCapture(e.pointerId);
      stage.classList.add('connecting');
      return;
    }

    const goBoard = e.target.closest('[data-goboard]');
    if (goBoard && goBoard.dataset.goboard && presses === 2) {
      const target = UI.lib.index.find(b => b.id === goBoard.dataset.goboard);
      if (target) { UI.go('board', { path: target.path }); return; }
      flash('That canvas is no longer in the library');
      return;
    }

    // Clicking an arrow selects it, so it can be removed.
    const wire = e.target.closest('[data-arrow]');
    if (wire) {
      Atlas.picked.clear(); Atlas.sel = { cardId: null, cmpId: null, arrowId: wire.dataset.arrow }; Atlas.emit();
      if (presses === 2) MENU.labelArrow();
      return;
    }

    if (rz && Atlas.sc) {
      target = Atlas.sc;
      start = { w: target._w, h: target._h, width: { ...target.width }, height: { ...target.height } };
      mode = 'rz-' + rz.dataset.rz;
      stage.setPointerCapture(e.pointerId);
      return;
    }

    if (pressCardControl(e.target, cardEl)) return;

    if (cardEl) {
      const cardId = cardEl.dataset.c;
      const top = rootCardId(cardId);
      // Shift-click adds a card to the selection or takes it out. In text being
      // written it extends the text selection instead, as it does everywhere.
      if (e.shiftKey && top && !e.target.hasAttribute('contenteditable')) {
        const now = new Set(Atlas.picked.size ? Atlas.picked : Atlas.sc ? [rootCardId(Atlas.sc.id)] : []);
        if (now.has(top)) now.delete(top); else now.add(top);
        Atlas.pick([...now]);
        return;
      }
      /* A double-click on a card, away from its words, is for writing in it: the caret
         goes to the end of the piece of writing under the pointer, or of the card's first,
         when the press lifts without having moved the card. Left selected, the card took
         the keys typed next as its shortcuts. The press can still pick the card up and
         drag it. It is cancelled, so the browser moves the focus nowhere in between. */
      if (presses === 2 && !Present.on && !window.READONLY && !e.target.closest('[contenteditable], input, textarea, select')) {
        typeDue = { cardId, cmpId: e.target.closest('[data-k]')?.dataset.k };
        e.preventDefault();
        ownPress = true;
      }
      // Pressing on one of several selected cards picks them all up together.
      if (Atlas.picked.has(top)) {
        target = Atlas.card(top);
        group = new Set(Atlas.picked);
        measure();
        startPositions = dragStart = new Map(Atlas.board.cards.map(c => [c.id, { x: c.x, y: c.y }]));
        pushAxis = new Map();
        pushedNow = new Set();
        mode = 'many';
        document.body.classList.add('dragging');
        stage.setPointerCapture(e.pointerId);
        return;
      }
      const cmpEl = e.target.closest('[data-k]');
      const already = Atlas.sel.cardId === cardId;
      /* Clicking inside a card that is already selected means "edit this", so the
         caret goes where the click landed. Selecting the component rebuilds the
         card first, which is why this cannot be left to the browser: the element
         it was aiming at no longer exists by the time it gets there, and the click
         used to land on nothing at all. Only when the rebuild actually happened,
         so pressing down to drag out a text selection still works. */
      const seq = renderSeq;
      Atlas.select(cardId, already && cmpEl ? cmpEl.dataset.k : null);
      if (already && cmpEl && renderSeq !== seq) caretFromPoint(e.clientX, e.clientY);

      // On a board you can only view, the press selects the card (to comment on it) and a drag pans.
      if (window.READONLY) {
        mode = 'pan'; start = { x: camera.x, y: camera.y };
        stage.setPointerCapture(e.pointerId);
        return;
      }

      // Text and fields on a card take the press themselves; anywhere else on it picks it up.
      if (!e.target.closest('[contenteditable], input, textarea, select') && !Atlas.find(cardId).parent) {
        target = Atlas.card(cardId);
        // Push works off measured rectangles, so they have to be right before the
        // first frame, not a frame or two into the gesture.
        measure();
        start = { x: target.x, y: target.y };
        startPositions = dragStart = new Map(Atlas.board.cards.map(c => [c.id, { x: c.x, y: c.y }]));
        pushAxis = new Map();
        pushedNow = new Set();
        mode = 'move';
        // Nothing eases while a drag is in flight. A transition on a target that
        // moves every frame never arrives, and the neighbours trail the cursor.
        document.body.classList.add('dragging');
        stage.setPointerCapture(e.pointerId);
      }
      return;
    }

    /* Double-clicking empty canvas makes a card there, with the caret in it.
       On an infinite canvas the gesture for "something goes here" is pointing at
       where it goes; having to find a button in a bar first is the step. */
    if (presses === 2) {
      const p = camera.toBoard(e.clientX, e.clientY);
      const fresh = blankCard(p.x - DEFAULT_W / 2, p.y - 30);
      Atlas.apply({ type: 'createCard', parentId: null, card: fresh });
      typeIn(fresh.id);
      e.preventDefault();
      ownPress = true;
      mode = null;
      return;
    }

    /* Dragging on empty canvas draws a box, and the cards it touches are selected
       together; with Shift they join what is already selected. Presenting, and on a
       board you can only view, the drag still pans: there is nothing to select for. */
    if (Present.on || window.READONLY) {
      Atlas.select(null, null);
      mode = 'pan'; start = { x: camera.x, y: camera.y };
      stage.classList.add('panning');
      stage.setPointerCapture(e.pointerId);
      return;
    }
    const base = !e.shiftKey ? [] : Atlas.picked.size ? [...Atlas.picked] : Atlas.sc ? [rootCardId(Atlas.sc.id)] : [];
    if (!e.shiftKey) Atlas.select(null, null);
    box = { x: e.clientX, y: e.clientY, base: new Set(base), hits: new Set(base), el: null };
    mode = 'box';
    stage.setPointerCapture(e.pointerId);
  });

  // The right button pans, so the browser's menu (Back, Reload, Inspect) stays out
  // of the way on the canvas. Text keeps it: that is where spelling and paste live.
  // The address field of a new link: Enter fetches the preview; Escape leaves it.
  stage.addEventListener('keydown', e => {
    const input = e.target.closest?.('input.urlin');
    if (!input) return;
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      const cardEl = input.closest('[data-c]');
      if (cardEl) setLink(cardEl.dataset.c, input.dataset.linkurl, input.value);
    } else if (e.key === 'Escape') input.blur();
  });

  // A button on a card pressed from the keyboard: a click with no pointer before it.
  stage.addEventListener('click', e => {
    // The press already opened it; the click that follows must not open it again.
    if (e.detail !== 0 && e.target.closest('a.openlink')) { e.preventDefault(); return; }
    if (e.detail !== 0) return;
    const cardEl = cardElOf(e);
    if (cardEl && pressCardControl(e.target, cardEl)) e.preventDefault();
  });
  stage.addEventListener('contextmenu', e => {
    if (!onBoard() || e.target.closest('[contenteditable], input, textarea, select, #side')) return;
    e.preventDefault();
  });

  stage.addEventListener('pointermove', e => {
    if (fingers.has(e.pointerId) && gesture) {
      e.preventDefault();
      const tap = taps.get(e.pointerId);
      if (tap && Math.hypot(e.clientX - tap.x, e.clientY - tap.y) > 10) taps.delete(e.pointerId);
      fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      const [a, b = a] = [...fingers.values()];
      const mx = (a.x + b.x) / 2, my = (a.y + b.y) / 2;
      const distance = Math.hypot(a.x - b.x, a.y - b.y);
      const z = gesture.distance ? Math.max(0.05, Math.min(4, gesture.z * distance / gesture.distance)) : gesture.z;
      if (z !== camera.z) zoomGesture();
      camera.x = mx - ((gesture.mx - gesture.x) / gesture.z) * z;
      camera.y = my - ((gesture.my - gesture.y) / gesture.z) * z;
      camera.z = z;
      camera.apply();
      return;
    }
    if (!mode) return;
    const dx = e.clientX - sx, dy = e.clientY - sy;

    if (mode === 'cmpdrag') {
      showInsertion(e.clientX, e.clientY);
      return;
    }

    if (mode === 'connect') {
      const a = rectOf(target);
      const p = camera.toBoard(e.clientX, e.clientY);
      renderArrows({ x0: a.x + a.w / 2, y0: a.y + a.h / 2, x1: p.x, y1: p.y });
      const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-c]');
      document.querySelectorAll('.card.linkto').forEach(el => el.classList.remove('linkto'));
      if (over && over.dataset.c !== target.id) over.classList.add('linkto');
      return;
    }

    if (mode === 'pan') { camera.x = start.x + dx; camera.y = start.y + dy; camera.apply(); return; }

    if (mode === 'box') {
      if (!box.el && Math.hypot(dx, dy) < 4) return;
      if (!box.el) { box.el = document.createElement('div'); box.el.id = 'marquee'; document.body.appendChild(box.el); }
      const x0 = Math.min(box.x, e.clientX), y0 = Math.min(box.y, e.clientY);
      const x1 = Math.max(box.x, e.clientX), y1 = Math.max(box.y, e.clientY);
      Object.assign(box.el.style, { left: x0 + 'px', top: y0 + 'px', width: x1 - x0 + 'px', height: y1 - y0 + 'px' });
      const a = camera.toBoard(x0, y0), b = camera.toBoard(x1, y1);
      const hits = new Set(box.base);
      for (const c of Atlas.board.cards) {
        const r = rectOf(c);
        if (r.x < b.x && r.x + r.w > a.x && r.y < b.y && r.y + r.h > a.y) hits.add(c.id);
      }
      // Shown as the box grows, straight on the cards: the model is set once, at the end.
      for (const id of new Set([...hits, ...box.hits])) mountedEls.get(id)?.classList.toggle('picked', hits.has(id));
      box.hits = hits;
      return;
    }

    if (mode === 'many') {
      const mx = Math.round(dx / camera.z), my = Math.round(dy / camera.z);
      const lifted = [];
      for (const id of group) {
        const c = Atlas.card(id), p = startPositions.get(id);
        if (c && p) { c.x = p.x + mx; c.y = p.y + my; paintCard(id); lifted.push(c); }
      }
      // The group shoves its neighbours aside as one rigid piece, as a single card does.
      if (dragPushes()) {
        const now = pushNeighbours(lifted, startPositions, pushAxis);
        for (const id of pushedNow) if (!now.has(id)) paintCard(id);
        for (const id of now) paintCard(id);
        pushedNow = now;
      }
      queueArrows();
      return;
    }

    if (mode === 'move') {
      target.x = Math.round(start.x + dx / camera.z);
      target.y = Math.round(start.y + dy / camera.z);
      paintCard(target.id);
      if (dragPushes()) {
        const now = pushNeighbours(target, startPositions, pushAxis);
        // Cards that were shoved a moment ago and are clear now have been put
        // back in the model, so their DOM has to follow them home.
        for (const id of pushedNow) if (!now.has(id)) paintCard(id);
        for (const id of now) paintCard(id);
        pushedNow = now;
      }
      queueArrows();
      return;
    }

    if (mode.startsWith('rz')) {
      const dir = mode.slice(3);
      const el = mountedEls.get(target.id);
      if (dir.includes('e')) {
        const w = Math.max(MIN_W, Math.round(start.w + dx / camera.z));
        target.width = { mode: 'fixed', value: w };
        boardChanged();
        el.style.width = w + 'px'; el.style.maxWidth = 'none';
      }
      if (dir.includes('s')) {
        const hh = Math.max(MIN_H, Math.round(start.h + dy / camera.z));
        target.height = { mode: 'fixed', value: hh };
        boardChanged();
        el.style.height = hh + 'px';
      }
      measure(); renderArrows();
      return;
    }
  });

  stage.addEventListener('pointerup', e => {
    const tap = taps.get(e.pointerId);
    taps.delete(e.pointerId);
    if (fingers.delete(e.pointerId)) {
      if (tap && fingers.size === 0) tapped(tap.target, e.clientX, e.clientY);
      beginGesture();
      return;
    }
    // A double-click on a card that moved nothing puts the caret in it, as the press ends.
    const due = typeDue;
    typeDue = null;
    const lifting = (mode === 'move' || mode === 'many') && !!target;
    const writeIn = !!due && (!mode || lifting) && !(lifting && Atlas.board.cards.some(c => {
      const p = startPositions.get(c.id);
      return p && (c.x !== p.x || c.y !== p.y);
    }));

    stage.classList.remove('panning');
    document.body.classList.remove('dragging');
    pushAxis = new Map();
    pushedNow = new Set();
    document.querySelectorAll('.card.linkto').forEach(el => el.classList.remove('linkto'));

    if (mode === 'cmpdrag' && dragCmp) {
      const drop = insertionTarget(e.clientX, e.clientY);
      clearInsertion();
      if (drop) {
        // The line is drawn among the parts as they stand; placeComponent counts after the
        // dragged part has left its list, so a part moving down its own list lands one sooner.
        const hit = findCmp(Atlas.card(dragCmp.cardId), dragCmp.cmpId);
        const owner = hit && allCmps(Atlas.card(dragCmp.cardId)).find(x => x.cmp.children === hit.list);
        const same = hit && (owner?.cmp.id ?? null) === (drop.parentCmpId ?? null);
        const index = same && hit.index < drop.index ? drop.index - 1 : drop.index;
        if (!same || index !== hit.index) {
          Atlas.apply({ type: 'placeComponent', cardId: dragCmp.cardId, cmpId: dragCmp.cmpId,
                        parentCmpId: drop.parentCmpId, index });
        }
      }
      dragCmp = null; dragCmpState = null; mode = null;
      try { stage.releasePointerCapture(e.pointerId); } catch {}
      return;
    }

    if (mode === 'connect' && target) {
      const over = document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-c]');
      const source = target.id;
      if (over && over.dataset.c !== source) {
        Atlas.apply({ type: 'createArrow',
          arrow: { id: nid('a'), from: { cardId: source }, to: { cardId: over.dataset.c } } });
      } else if (!over) {
        // Dropping on empty canvas creates the card you were about to write,
        // already connected. Thinking out loud should not need two steps.
        const p = camera.toBoard(e.clientX, e.clientY);
        const fresh = blankCard(p.x - DEFAULT_W / 2, p.y - 30);
        Atlas.apply({ type: 'createCard', parentId: null, card: fresh }, { label: 'New connected card' });
        Atlas.apply({ type: 'createArrow',
          arrow: { id: nid('a'), from: { cardId: source }, to: { cardId: fresh.id } } });
        typeIn(fresh.id);
      } else {
        renderArrows();
      }
      mode = null; target = null;
      try { stage.releasePointerCapture(e.pointerId); } catch {}
      return;
    }

    if (mode === 'box') {
      box.el?.remove();
      if (box.el) Atlas.pick([...box.hits]);
      box = null;
    }

    if (mode === 'many' && target) {
      const moved = [...group].some(id => { const c = Atlas.card(id), p = startPositions.get(id); return c && p && (c.x !== p.x || c.y !== p.y); });
      if (!moved) {
        // A click on one of them, without dragging, picks that one on its own.
        Atlas.select(target.id, null);
      } else {
        // The group lands where it was dropped, with anything it shoved.
        const finals = [];
        for (const [id, p] of startPositions) {
          const c = Atlas.card(id);
          if (!c || (c.x === p.x && c.y === p.y)) continue;
          finals.push({ cardId: id, x: c.x, y: c.y });
          c.x = p.x; c.y = p.y;
        }
        if (finals.length) dropCards(finals, 'Move cards');
        else { positionAll(); renderArrows(); }
      }
    }

    if (mode === 'move' && target) {
      const finals = Atlas.board.cards
        .filter(c => startPositions.has(c.id))
        .map(c => ({ cardId: c.id, x: c.x, y: c.y }))
        .filter(m => { const p = startPositions.get(m.cardId); return p.x !== m.x || p.y !== m.y; });

      if (finals.length) {
        for (const [id, p] of startPositions) {
          const c = Atlas.card(id);
          if (c) { c.x = p.x; c.y = p.y; }
        }
        // A drag is intent: place it exactly there.
        dropCards(finals, 'Move card');
      }
    }
    if (mode?.startsWith('rz') && target) {
      // Back to the sizes it had, so undo returns to them: a fixed height stays fixed.
      const w = { ...target.width }, hh = { ...target.height };
      target.width = start.width;
      target.height = start.height;
      boardChanged();
      Atlas.apply({ type: 'resizeCard', cardId: target.id, width: w, height: hh });
    }
    mode = null; target = null;
    try { stage.releasePointerCapture(e.pointerId); } catch {}
    if (writeIn) typeIn(due.cardId, due.cmpId);
  });

  stage.addEventListener('wheel', e => {
    if (!onBoard()) return;          // a screen is in front; let it scroll
    e.preventDefault();
    if (e.ctrlKey || e.metaKey) { zoomGesture(); camera.zoomAt(e.clientX, e.clientY, Math.exp(-e.deltaY * 0.01)); }
    else { camera.x -= e.deltaX; camera.y -= e.deltaY; camera.apply(); }
  }, { passive: false });

  document.addEventListener('input', e => {
    const ed = e.target.closest?.('[contenteditable]');
    if (ed) noteEdit(ed);
  });
  document.addEventListener('blur', () => commitEdit(), true);

  // Toggles and accordions are opened on pointerdown, next to every other
  // control on a card. Nothing is left for click to do.

  // Paste an image from the clipboard, or drop files onto the canvas.
  document.addEventListener('paste', async e => {
    if (!onBoard()) return;          // a screen's own fields handle their paste
    // A field (a size, a link's address) takes its own paste.
    if (e.target.closest?.('input, textarea, select')) return;
    const items = [...(e.clipboardData?.items || [])];
    const img = items.find(i => i.type.startsWith('image/'));
    if (img) {
      e.preventDefault();
      const file = img.getAsFile();
      if (file) await insertImage(file);
      return;
    }
    /* Into a card: the words, and nothing else.
     *
     * A contenteditable accepts whatever HTML the clipboard is carrying — another
     * app's fonts, colours, sizes and links — and the card then shows type nobody
     * chose. The model has only ever held text, so only text goes in. insertText rather than
     * writing the node ourselves, so the browser's own undo stays in step. */
    if (e.target.hasAttribute?.('contenteditable')) {
      e.preventDefault();
      const plain = (e.clipboardData?.getData('text/plain') || '').replace(/\r\n?/g, '\n');
      if (plain) document.execCommand('insertText', false, plain);
      return;
    }

    const text = (e.clipboardData?.getData('text') || '').trim();
    if (!text) return;
    /* Text pasted onto the canvas is a card. It was going to be one anyway, and
       making the card first, then clicking into it, then pasting, is three steps
       for something the paste already said. */
    if (!/^https?:\/\/\S+$/.test(text)) {
      e.preventDefault();
      const cmp = { ...newComponent('text'), text };
      if (Atlas.sc) {
        Atlas.apply({ type: 'addComponent', cardId: Atlas.sc.id, component: cmp }, { label: 'Paste text' });
      } else {
        const mid = visibleCentre();
        const p = camera.toBoard(mid.x, mid.y);
        Atlas.apply({ type: 'createCard', parentId: null,
          card: newCard({ x: Math.round(p.x - DEFAULT_W / 2), y: Math.round(p.y - 40), components: [cmp] }) },
          { label: 'Paste text' });
      }
      return;
    }
    // A pasted URL becomes a preview card, fetched once. Not a live embed:
    // a board should not change under you, or show a cookie banner on camera.
    e.preventDefault();
    const into = Atlas.sc ? Atlas.sc.id : null;   // decided now, before the fetch
    flash('Fetching preview…');
    let meta = { title: text, description: '', host: '', url: text };
    try { meta = (await Store.linkPreview(text)) || meta; } catch {}
    const cmp = { ...newComponent('link'), ...meta };
    if (into && Atlas.card(into)) Atlas.apply({ type: 'addComponent', cardId: into, component: cmp }, { label: 'Add link' });
    else {
      const p = camera.toBoard(innerWidth / 2 - 190, 200);
      Atlas.apply({ type: 'createCard', parentId: null,
        card: newCard({ x: Math.round(p.x), y: Math.round(p.y), components: [cmp] }) }, { label: 'Add link' });
    }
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
    /* The canvas keyboard is the canvas's. Off a board every one of these keys
       belongs to whatever screen is up — Backspace in a task title is a
       backspace, not "delete the selection". */
    if (!onBoard()) return;

    /* Present has a keyboard of its own, in present.js, and the canvas's must
       stay out of its way. Every one of these leaked through: an arrow key both
       glided the camera to the next beat and nudged it 90px sideways, space
       armed the pan cursor mid-glide, `?` put the shortcut list on screen in the
       middle of a recording, and Backspace deleted the card being presented. */
    if (Present.on) return;

    if (e.target.hasAttribute?.('contenteditable')) {
      /* Mid-composition the keys belong to the input method. Enter means "accept
         this candidate", not "open the next line of the list", and taking it
         here loses the word being written. */
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === 'Escape') { e.target.blur(); return; }
      if (bindingFor(e)?.cmd === 'find') { e.preventDefault(); e.target.blur(); runCommand('find'); return; }

      /* Bold, italic and underline only where the board keeps them (KOB-92). In a
         list line or code the browser would style the words on screen and the board
         would save them plain. */
      if ((e.metaKey || e.ctrlKey) && !e.altKey && ['KeyB', 'KeyI', 'KeyU'].includes(e.code)) {
        const cardEl = e.target.closest('[data-c]'), cmpEl = e.target.closest('[data-k]');
        const k = cardEl && cmpEl && Atlas.component(cardEl.dataset.c, cmpEl.dataset.k);
        if (!markable(k, e.target.dataset.edit)) { e.preventDefault(); return; }
      }

      /* Removing the part you are writing in.
       *
       * Backspace inside text means backspace, so there was no key that deleted a
       * component once the caret was in one — and since clicking a part of a card
       * puts the caret in it, that was most of the time. Whether you could delete
       * something depended on whether you happened to have landed in its text,
       * which is not a rule anyone can hold. This one works either way. */
      if ((e.metaKey || e.ctrlKey) && (e.key === 'Backspace' || e.key === 'Delete')) {
        e.preventDefault();
        pending = null;            // no sense saving text into something being removed
        MENU.delete();
        return;
      }

      /* A list grows and shrinks from the keyboard, because reaching for a button
         to add the next line is not how anyone writes a list. Enter opens the next
         line, backspace on an empty one closes it. Bullet lists and checklists
         both: they are the same list, and Enter doing nothing on one of them was
         only ever an oversight. */
      const field = e.target.dataset.edit || '';
      const cmpEl = e.target.closest('[data-k]'), cardEl2 = e.target.closest('[data-c]');
      const kind = cmpEl && cardEl2
        ? Atlas.component(cardEl2.dataset.c, cmpEl.dataset.k)?.kind : null;
      if (LIST_KINDS.has(kind) && field.startsWith('items.')) {
        const i = +field.split('.')[1];
        const cardId = cardEl2.dataset.c, cmpId = cmpEl.dataset.k;
        if (e.key === 'Enter' && !e.shiftKey) {
          e.preventDefault();
          // The line splits at the caret: what follows it (less any selected words) starts the next line.
          const line = e.target, sel = getSelection();
          let before = line.textContent, after = '';
          if (sel.rangeCount && line.contains(sel.anchorNode)) {
            const r = sel.getRangeAt(0), head = document.createRange(), tail = document.createRange();
            head.selectNodeContents(line); head.setEnd(r.startContainer, r.startOffset);
            tail.selectNodeContents(line); tail.setStart(r.endContainer, r.endOffset);
            before = head.toString(); after = tail.toString();
          }
          commitEdit();                                  // keep what was typed
          if (editList(cardId, cmpId, { op: 'split', at: i, before, after }))
            focusListLine(cardId, cmpId, i + 1, true);
          return;
        }
        if (e.key === 'Backspace' && e.target.textContent === '') {
          e.preventDefault();
          pending = null;                                // nothing to save from an empty line
          if (editList(cardId, cmpId, { op: 'remove', at: i }))
            focusListLine(cardId, cmpId, Math.max(0, i - 1));
          return;
        }
      }
      return;
    }
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;

    // A card just made with the caret still due: the character starts its text.
    if (caretFirst(e)) return;

    /* A focused control (in the inspector, the status bar, the rail, the bar over the
       selection, or on a card) keeps its own keys: Enter and Space press it, Tab moves
       on, the arrows move within it. Enter used to start writing in the card instead,
       Tab walked its parts and Space armed panning. Shortcuts with ⌘ still work. */
    if (e.target.closest?.('button, a[href], [role="switch"], [role="tab"]') && !e.metaKey && !e.ctrlKey
        && (e.key === 'Enter' || e.key === ' ' || e.key === 'Tab' || /^Arrow/.test(e.key))) return;

    const meta = e.metaKey || e.ctrlKey;
    const card = Atlas.sc, cmp = Atlas.sk;

    if (meta && e.key.toLowerCase() === 'z') { e.preventDefault(); e.shiftKey ? Atlas.redo() : Atlas.undo(); return; }
    if (connecting) {
      if (/^Arrow/.test(e.key)) { e.preventDefault(); stepConnecting(e.key.slice(5).toLowerCase()); return; }
      if (e.key === 'Enter') { e.preventDefault(); finishConnecting(); return; }
      if (e.key === 'Escape') { e.preventDefault(); stopConnecting(); return; }
      if (!['Shift', 'Alt', 'Control', 'Meta'].includes(e.key)) stopConnecting();
    }
    const bound = bindingFor(e);
    if (bound) {
      e.preventDefault();
      if (!e.repeat) runCommand(bound.cmd);
      return;
    }
    // The layout toggle is a menu item like every other command, so the shortcut
    // lives there. Binding it here as well only shadowed it.

    // Hold space to pan, wherever the cursor is.
    if (e.code === 'Space' && !spaceHeld) {
      spaceHeld = true;
      document.getElementById('stage').classList.add('panning');
      e.preventDefault();
      return;
    }

    if (e.key === 'Backspace' || e.key === 'Delete') { e.preventDefault(); MENU.delete(); return; }
    if (e.key === 'Enter' && !meta && Atlas.sel.arrowId) { e.preventDefault(); MENU.labelArrow(); return; }

    if (e.key === '?' && !meta) { e.preventDefault(); showKeys(); return; }

    // Escape steps out one level rather than clearing everything at once.
    if (e.key === 'Escape') {
      e.preventDefault();
      if (Present.on) return;
      if (cmp) Atlas.select(card.id, null);
      else Atlas.select(null, null);
      return;
    }

    /* Walking the board by keyboard.
     *
     * Option and an arrow goes to the nearest card that way, so a board can be
     * read without touching the trackpad; the plain arrows keep nudging, which is
     * what they have always done to a card you have picked up. With nothing
     * selected they have nothing to nudge, so they pan instead of doing nothing. */
    if (/^Arrow/.test(e.key) && e.altKey) {
      e.preventDefault();
      const dir = e.key.slice(5).toLowerCase();
      const next = nearestCard(card, dir);
      if (next) { Atlas.select(next.id, null); camera.reveal(next); }
      return;
    }

    // Arrow keys nudge several selected cards together, as one undo step per run.
    if (/^Arrow/.test(e.key) && !meta && Atlas.picked.size) {
      e.preventDefault();
      const step = e.shiftKey ? 26 : 1;
      const dx = (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0);
      const dy = (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0);
      const cards = actedOn();
      Atlas.apply({ type: 'moveCards', moves: cards.map(c => ({ cardId: c.id, x: c.x + dx, y: c.y + dy })) },
                  { reflow: false, label: 'Nudge cards', coalesce: 'nudge:' + cards.map(c => c.id).join(',') });
      return;
    }

    if (/^Arrow/.test(e.key) && !meta && !card) {
      e.preventDefault();
      const step = e.shiftKey ? 320 : 90;
      camera.x -= (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0);
      camera.y -= (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0);
      camera.apply();
      return;
    }

    if (!card) return;

    // Arrow keys nudge; shift moves by a grid step.
    if (/^Arrow/.test(e.key) && !meta) {
      e.preventDefault();
      const step = e.shiftKey ? 26 : 1;
      const dx = (e.key === 'ArrowRight' ? step : e.key === 'ArrowLeft' ? -step : 0);
      const dy = (e.key === 'ArrowDown' ? step : e.key === 'ArrowUp' ? -step : 0);
      Atlas.apply({ type: 'moveCard', cardId: card.id, x: card.x + dx, y: card.y + dy },
                  { reflow: false, label: 'Nudge card', coalesce: 'nudge:' + card.id });
      return;
    }

    // Cmd-arrow reorders the selected component.
    if (meta && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && cmp) {
      e.preventDefault();
      const hit = findCmp(card, cmp.id);
      Atlas.apply({ type: 'moveComponent', cardId: card.id, cmpId: cmp.id,
                    to: hit.index + (e.key === 'ArrowUp' ? -1 : 1) });
      return;
    }

    // Enter edits: the selected component, or the card's first piece of text.
    if (e.key === 'Enter' && !meta) {
      e.preventDefault();
      const target = cmp && isTextKind(cmp.kind) ? cmp : allCmps(card).map(x => x.cmp).find(x => isTextKind(x.kind));
      if (!target) return;
      if (!cmp) Atlas.select(card.id, target.id);
      requestAnimationFrame(() => {
        const el = cardElement(card.id)?.querySelector(`[data-k="${target.id}"] [contenteditable]`);
        if (el) { el.focus(); document.getSelection()?.selectAllChildren(el); }
      });
      return;
    }

    // Tab walks the components of the selected card.
    if (e.key === 'Tab') {
      e.preventDefault();
      const list = allCmps(card).map(x => x.cmp);
      if (!list.length) return;
      const dir = e.shiftKey ? -1 : 1;
      const i = cmp ? list.findIndex(x => x.id === cmp.id) : (dir > 0 ? -1 : 0);
      const next = list[((i + dir) % list.length + list.length) % list.length];
      Atlas.select(card.id, next.id);
      return;
    }
  });

  addEventListener('keyup', e => {
    if (!onBoard()) { spaceHeld = false; return; }
    if (e.code === 'Space') {
      spaceHeld = false;
      document.getElementById('stage').classList.remove('panning');
    }
  });

  document.getElementById('tabs').onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    tab = b.dataset.tab; drawSidebar();
  };
  document.getElementById('toggleSide').onclick = () => setSidebar(!sidebarHidden());
  document.querySelectorAll('#status [data-act]').forEach(b => b.onclick = () => { if (Object.hasOwn(MENU, b.dataset.act)) MENU[b.dataset.act](); });

  // resizable sidebar
  const grab = document.getElementById('grab'), side = document.getElementById('side');
  grab.addEventListener('pointerdown', e => {
    const startX = e.clientX, startW = side.offsetWidth;
    const move = ev => {
      const w = Math.max(260, Math.min(560, startW - (ev.clientX - startX)));
      document.documentElement.style.setProperty('--side-w', w + 'px');
    };
    const up = () => { removeEventListener('pointermove', move); removeEventListener('pointerup', up); };
    addEventListener('pointermove', move); addEventListener('pointerup', up);
  });
}

/**
 * Import an image into the board package and place it. Dropped on empty canvas it
 * becomes its own card; with a card selected it joins that card.
 */
/** The images a board stores (`boards.writeMedia` takes these and no others). Not SVG: it can carry script (KOB-99). */
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];

/** Open a file picker and drop the result into an existing image component. */
function chooseImageFor(cardId, cmpId) {
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = IMAGE_TYPES.join(',');
  input.style.display = 'none';
  document.body.appendChild(input);
  input.onchange = async () => {
    const file = input.files?.[0];
    input.remove();
    if (!file) return;
    const written = await writeImage(file);
    if (!written) return;
    Atlas.apply({ type: 'patchComponent', cardId, cmpId, patch: { media: written } }, { label: 'Add image' });
  };
  input.click();
}

/** Import a file into the board package and return its stored name. */
async function writeImage(file) {
  if (!IMAGE_TYPES.includes(file.type)) {
    flash(`${file.type === 'image/svg+xml' ? 'SVG images' : 'Those files'} can't go on a canvas. Use a PNG, JPEG, GIF or WebP.`);
    return null;
  }
  const base64 = await new Promise(res => {
    const r = new FileReader();
    r.onload = () => res(String(r.result).split(',')[1]);
    r.readAsDataURL(file);
  });
  const ext = (file.type.split('/')[1] || 'png').replace('jpeg', 'jpg');
  let written;
  try { written = await Store.writeMedia(base64, ext); } catch (err) { flash(err?.message || 'Could not import that image'); return null; }
  if (!written?.name) { flash('Could not import that image'); return null; }
  return written.name;
}

async function insertImage(file, at) {
  // Where it goes is decided now: the upload takes a while, and the selection may move meanwhile.
  const into = !at && Atlas.sc ? Atlas.sc.id : null;
  const name = await writeImage(file);
  if (!name) return;
  const cmp = { ...newComponent('image'), media: name };
  if (into && Atlas.card(into)) {
    Atlas.apply({ type: 'addComponent', cardId: into, component: cmp }, { label: 'Add image' });
  } else {
    const p = at || camera.toBoard(innerWidth / 2 - 190, 200);
    Atlas.apply({ type: 'createCard', parentId: null,
      card: newCard({ x: Math.round(p.x), y: Math.round(p.y), components: [cmp] }) }, { label: 'Add image' });
  }
  flash('Image added');
}

/* ---------------------------------------------------------------- component drag
 * Components reorder by dragging their handle, and can be dropped into or out of
 * a toggle. The line shows exactly where it will land. */

function insertionTarget(px, py) {
  if (!dragCmpState) return null;
  const cardEl = cardElement(dragCmpState.cardId);
  if (!cardEl) return null;
  const card = Atlas.card(dragCmpState.cardId);

  let best = null;
  const consider = (list, parentCmpId, container) => {
    const rects = list.map(k => {
      const el = cardEl.querySelector(`[data-k="${k.id}"]`);
      return el ? { k, r: el.getBoundingClientRect() } : null;
    }).filter(Boolean);

    const box = container.getBoundingClientRect();
    if (px < box.left - 24 || px > box.right + 24 || py < box.top - 24 || py > box.bottom + 24) return;

    let index = rects.length;
    for (let i = 0; i < rects.length; i++) {
      if (py < rects[i].r.top + rects[i].r.height / 2) { index = i; break; }
    }
    const depth = parentCmpId ? 1 : 0;
    if (!best || depth >= best.depth) {
      const y = index < rects.length ? rects[index].r.top - 3
              : (rects.length ? rects[rects.length - 1].r.bottom + 3 : box.top + 6);
      best = { parentCmpId, index, depth, y, left: box.left, right: box.right };
    }
  };

  consider(card.components, null, cardEl);
  for (const { cmp } of allCmps(card)) {
    if (cmp.kind !== 'toggle') continue;
    const inner = cardEl.querySelector(`[data-k="${cmp.id}"] .tinner`);
    if (inner && cmp.open) consider(cmp.children || [], cmp.id, inner);
  }
  return best;
}

let dragCmpState = null;

/* Where every card was when the drag in progress began. Each frame of a drag puts
   the cards it is not carrying back there before shoving them, so a card someone
   else moves meanwhile has its new place written here (receive), or the next frame
   would put it back. */
let dragStart = null;

function followRemoteMoves(ops) {
  if (!dragStart || !document.body.classList.contains('dragging')) return;
  for (const op of ops) {
    if (op.type === 'batch') followRemoteMoves(op.ops);
    else if (op.type === 'moveCard') dragStart.set(op.cardId, { x: op.x, y: op.y });
    else if (op.type === 'moveCards') for (const m of op.moves) dragStart.set(m.cardId, { x: m.x, y: m.y });
  }
}

function showInsertion(px, py) {
  const t = insertionTarget(px, py);
  let line = document.getElementById('insertline');
  if (!t) { line?.remove(); return; }
  if (!line) {
    line = document.createElement('div');
    line.id = 'insertline';
    document.body.appendChild(line);
  }
  line.style.left = t.left + 'px';
  line.style.width = (t.right - t.left) + 'px';
  line.style.top = t.y + 'px';
}

function clearInsertion() { document.getElementById('insertline')?.remove(); }

/* ---------------------------------------------------------------- the keys
 *
 * Written down once, here, and shown on the canvas. The shortcuts existed before
 * this — in tooltips, and in a menu bar you have to go looking through — which is
 * the same as not existing: nobody found them, so the whole board was driven by
 * dragging. */
const MAC = /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/* Every command with a key, once. The key handler, the list of keys and the tooltips
 * all read this, so a key cannot be shown without working. That had happened: the list
 * was written for the desktop app's menu bar, and on the web nothing was listening.
 *
 * `mod` is ⌘ on a Mac and Ctrl elsewhere. Letters match the character typed, so they
 * follow the keyboard layout; digits and symbols match the key's place, so ⇧ 1 is still
 * 1. Keys a browser keeps for itself are avoided: Ctrl+Shift+T reopens a tab and Ctrl+1
 * switches to one, so tidying and zooming use keys a page is allowed to have. */
const BINDINGS = [
  { cmd: 'add:text', key: 'n' },
  { cmd: 'add:title', key: 'h' },
  { cmd: 'add:bullets', key: 'l' },
  { cmd: 'add:checklist', key: 'k' },
  { cmd: 'add:image', key: 'i' },
  { cmd: 'shapes', key: 's' },
  { cmd: 'newCard', key: 'enter', mod: true },
  { cmd: 'duplicate', key: 'd', mod: true },
  { cmd: 'selectAll', key: 'a', mod: true },
  { cmd: 'zoomIn', code: 'Equal', mod: true },
  { cmd: 'zoomOut', code: 'Minus', mod: true },
  { cmd: 'fit', code: 'Digit1', shift: true },
  { cmd: 'zoom100', code: 'Digit0', shift: true },
  { cmd: 'tidy', key: 't', shift: true },
  { cmd: 'toggleFlow', key: 'l', shift: true },
  { cmd: 'present', key: 'p', mod: true, shift: true },
  { cmd: 'toggleSide', code: 'Backslash', mod: true },
  { cmd: 'connect', key: 'c' },
  { cmd: 'zoomSelection', code: 'Digit2', shift: true },
  { cmd: 'find', key: 'f', mod: true },
  { cmd: 'overview', key: 'm' },
];

const bindingFor = e => BINDINGS.find(b =>
  (b.key ? e.key.toLowerCase() === b.key : e.code === b.code) &&
  !!b.mod === (e.metaKey || e.ctrlKey) && !!b.shift === e.shiftKey && !e.altKey);

/** How a key is written on this computer: ⌘ ⇧ on a Mac, Ctrl and Shift elsewhere. */
function keyText(text) {
  return MAC ? text : text.replace(/⌘ ?/g, 'Ctrl+').replace(/⇧ ?/g, 'Shift+').replace(/⌥ ?/g, 'Alt+');
}
function shortcutFor(cmd) {
  // Undo and redo are read before the bindings, so they are written out here.
  if (cmd === 'undo') return keyText('⌘ Z');
  if (cmd === 'redo') return keyText('⇧ ⌘ Z');
  const b = BINDINGS.find(x => x.cmd === cmd);
  if (!b) return '';
  const name = b.key === 'enter' ? '↩' : b.key ? b.key.toUpperCase()
    : { Equal: '=', Minus: '−', Backslash: '\\', Digit0: '0', Digit1: '1', Digit2: '2' }[b.code];
  return keyText([b.mod ? '⌘ ' : '', b.shift ? '⇧ ' : '', name].join(''));
}

/** Run a command by name, from a key or a button. */
function runCommand(cmd) {
  if (cmd.startsWith('add:')) MENU.add(cmd.slice(4));
  else Atlas.menu(cmd);
}

/* Hints (tips.js) say the key from BINDINGS, so they are right on every computer and cannot
   name a key that does nothing. */
function labelShortcuts() {
  const label = (el, cmd) => {
    const key = shortcutFor(cmd);
    const base = (el.dataset.tip || '').replace(/\s*\([^)]*\)$/, '');
    if (base) el.dataset.tip = key ? `${base} (${key})` : base;
  };
  document.querySelectorAll('#tools [data-tool]').forEach(el => label(el, 'add:' + el.dataset.tool));
  const shapes = document.getElementById('shapeBtn');
  if (shapes) label(shapes, 'shapes');
  document.querySelectorAll('#status [data-act]').forEach(el => label(el, el.dataset.act));
  const side = document.getElementById('toggleSide');
  if (side) label(side, 'toggleSide');
}

// A row's key is a command from BINDINGS, or written out when it is not a single key.
const KEYS = [
  ['Getting around', [
    ['Move around the canvas', 'Space + drag'],
    ['Or with the mouse', 'right-drag'],
    ['Pan with the keys', '← ↑ → ↓'],
    ['Jump to the next card', '⌥ ← ↑ → ↓'],
    ['Zoom in', 'zoomIn'],
    ['Zoom out', 'zoomOut'],
    ['Fit the whole canvas', 'fit'],
    ['Zoom to the selection', 'zoomSelection'],
    ['Actual size', 'zoom100'],
    ['Find on this canvas', 'find'],
    ['Overview map', 'overview'],
  ]],
  ['Writing', [
    ['Edit the selected card', '↩'],
    ['Next part of the card', '⇥ / ⇧ ⇥'],
    ['New line in a list', '↩'],
    ['Line break in text', '↩'],
    ['Remove an empty list line', '⌫'],
    ['Bold, italic, underline', '⌘ B / ⌘ I / ⌘ U'],
    ['Stop editing', 'esc'],
  ]],
  ['Building', [
    ['Add a note', 'add:text'],
    ['Add a heading', 'add:title'],
    ['Add a list', 'add:bullets'],
    ['Add a checklist', 'add:checklist'],
    ['Add an image', 'add:image'],
    ['Add a shape', 'shapes'],
    ['New card', 'newCard'],
    ['Duplicate', 'duplicate'],
    ['Connect to another card', 'connect'],
    ['Delete what is selected', '⌫'],
    ['Delete the part you are writing in', '⌘ ⌫'],
    ['Select with a box', 'drag on the canvas'],
    ['Add a card to the selection', '⇧ click'],
    ['Select every card', 'selectAll'],
    ['Move the selected cards', '← ↑ → ↓'],
    ['Move them further', '⇧ + arrows'],
    ['Reorder a part', '⌘ ↑ / ⌘ ↓'],
  ]],
  ['The canvas', [
    ['Undo / redo', '⌘ Z / ⇧ ⌘ Z'],
    ['Tidy the canvas', 'tidy'],
    ['Layout on or off', 'toggleFlow'],
    ['Present', 'present'],
    ['Sidebar', 'toggleSide'],
    ['This list', '?'],
  ]],
];

function drawKeys() {
  const body = document.getElementById('keysBody');
  if (!body || body.dataset.built) return;
  body.dataset.built = '1';
  body.innerHTML = KEYS.map(([group, rows]) => `<h4>${esc(group)}</h4>` + rows.map(([what, key]) =>
    `<div class="krow"><span>${esc(what)}</span><kbd>${esc(shortcutFor(key) || keyText(key))}</kbd></div>`).join('')).join('');
}

function showKeys(on) {
  const box = document.getElementById('keys');
  const body = document.getElementById('keysBody');
  const head = document.getElementById('keysHead');
  if (!box) return;
  if (on === undefined) on = !box.classList.contains('open');
  if (on) Overview.hide();
  drawKeys();
  box.classList.toggle('open', on);
  body.hidden = !on;
  head.setAttribute('aria-expanded', on ? 'true' : 'false');
  settings.keys = on;
  Store.writeSettings(settings);
}

/** A word over the canvas. Off a board the canvas is not there, so it is a toast. */
function flash(msg) {
  if (document.body.dataset.route !== 'board') { UI.toast(msg); return; }
  const el = document.getElementById('hint');
  el.textContent = msg; el.classList.add('on');
  clearTimeout(flash._t);
  flash._t = setTimeout(() => el.classList.remove('on'), 1800);
}

// ---------------------------------------------------------------- find

/* Find on this board (KOB-102). A big board mounts only the cards near the view, so the
   browser's own Find cannot see most of it. This looks through the board itself: every
   card and the cards inside it, the parts of toggles included. */
const FIND_SHOWN = 50;
let found = [], foundAt = 0;

/** Lower case, without accents, one character for each, so a place in it is the same place
    in the text. */
function foldText(text) {
  if (/^[\x00-\x7f]*$/.test(text)) return text.toLowerCase();
  let out = '';
  for (const ch of text) {
    const f = ch.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
    out += f.length === ch.length ? f : ch;
  }
  return out;
}

/** The words a card shows itself, without the cards inside it. */
function cardWords(c) {
  const out = [];
  for (const { cmp } of allCmps(c)) {
    for (const f of ['text', 'title', 'description', 'url', 'body', 'boardName']) {
      if (typeof cmp[f] === 'string' && cmp[f]) out.push(cmp[f]);
    }
    for (const item of Array.isArray(cmp.items) ? cmp.items : []) if (typeof item === 'string' && item) out.push(item);
  }
  return out.join('\n');
}

/** Every frame and card holding all the words asked for, top to bottom, then left to right. */
function findCards(query) {
  const words = foldText(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out = [];
  const walk = (cards, root) => {
    for (const c of cards) {
      const text = cardWords(c), folded = foldText(text);
      if (words.every(w => folded.includes(w))) out.push({ id: c.id, root: root || c, text, folded, words, at: folded.indexOf(words[0]) });
      if (c.children?.length) walk(c.children, root || c);
    }
  };
  walk(Atlas.board.cards, null);
  for (const f of framesOf()) {
    const text = frameName(f), folded = foldText(text), box = frameBox(f);
    if (box && words.every(w => folded.includes(w))) out.push({ id: `frame:${f.id}`, frame: f.id, root: box, text, folded, words, at: folded.indexOf(words[0]) });
  }
  return out.sort((a, b) => a.root.y - b.root.y || a.root.x - b.root.x);
}

/** The line of the card the first word is on, cut to fit, with every word asked for marked. */
function findSnippet(r) {
  const at = r.at;
  const lineStart = r.text.lastIndexOf('\n', at) + 1;
  let lineEnd = r.text.indexOf('\n', at);
  if (lineEnd < 0) lineEnd = r.text.length;
  const from = Math.max(lineStart, at - 30), to = Math.min(lineEnd, Math.max(at + 90, from + 120));
  const text = r.text.slice(from, to), folded = r.folded.slice(from, to);
  const marks = [];
  for (const w of r.words) {
    for (let i = folded.indexOf(w); i >= 0; i = folded.indexOf(w, i + w.length)) marks.push([i, i + w.length]);
  }
  marks.sort((a, b) => a[0] - b[0]);
  let html = from > lineStart ? '…' : '', last = 0;
  for (const [a, b] of marks) {
    if (a < last) continue;
    html += esc(text.slice(last, a)) + '<mark>' + esc(text.slice(a, b)) + '</mark>';
    last = b;
  }
  return html + esc(text.slice(last)) + (to < lineEnd ? '…' : '');
}

const findEl = id => document.getElementById(id);
const findOpen = () => !findEl('find').hidden;

function openFind() {
  if (Present.on) return;
  findEl('find').hidden = false;
  const input = findEl('findInput');
  input.focus();
  input.select();
  runFind();
}

function closeFind() {
  findEl('find').hidden = true;
  findEl('findInput').blur();
}

/** Look again, keeping the card that was picked if it still matches. */
function runFind() {
  const keep = found[foundAt]?.id;
  found = findCards(findEl('findInput').value);
  foundAt = Math.max(0, found.findIndex(r => r.id === keep));
  drawFind();
}

function drawFind() {
  const input = findEl('findInput'), list = findEl('findList');
  const asked = input.value.trim();
  const frames = found.filter(r => r.frame).length, cards = found.length - frames;
  const counted = (n, word) => n === 1 ? `1 ${word}` : `${n} ${word}s`;
  findEl('findCount').textContent = !asked ? '' : !found.length ? 'No cards'
    : frames ? [counted(frames, 'frame'), cards && counted(cards, 'card')].filter(Boolean).join(', ') : counted(cards, 'card');
  const shown = found.slice(0, FIND_SHOWN);
  list.innerHTML = shown.map((r, i) => {
    // Found below the card's first line: the first line says which card it is.
    const card = r.frame ? '<span class="fcard">Frame</span>'
      : r.text.lastIndexOf('\n', r.at) >= 0 ? `<span class="fcard">${esc(r.text.split('\n')[0].slice(0, 80))}</span>` : '';
    return `<div role="option" id="find-${i}" class="fres" data-i="${i}" aria-selected="${i === foundAt}"><span class="fsnip">${findSnippet(r)}</span>${card}</div>`;
  }).join('') + (found.length > FIND_SHOWN ? `<div class="fmore">${found.length - FIND_SHOWN} more. Add a word to narrow it down.</div>` : '');
  list.hidden = !shown.length;
  input.setAttribute('aria-expanded', shown.length ? 'true' : 'false');
  if (shown.length) input.setAttribute('aria-activedescendant', `find-${foundAt}`);
  else input.removeAttribute('aria-activedescendant');
  list.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
}

/** Bring a found card into view and select it. Far out, or too big for the view (a phone),
    it comes in whole, at a size you can read. */
function goToFound(i) {
  const r = found[i];
  if (r?.frame && frameById(r.frame)) {
    foundAt = i;
    showFrame(r.frame);
    drawFind();
    return;
  }
  if (!r || r.frame || !Atlas.card(r.id) || !Atlas.card(r.root.id)) { runFind(); return; }
  foundAt = i;
  const fits = (r.root._w || DEFAULT_W) * camera.z <= innerWidth - 140 && (r.root._h || 160) * camera.z <= innerHeight - 140;
  if (camera.z < 0.5 || !fits) camera.fitTo([r.root], 1);
  else camera.reveal(r.root);
  Atlas.select(r.id, null);
  drawFind();
}

function wireFind() {
  const input = findEl('findInput'), list = findEl('findList');
  input.addEventListener('input', runFind);
  input.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return;
    const shown = Math.min(found.length, FIND_SHOWN);
    if (e.key === 'Escape') { e.preventDefault(); closeFind(); return; }
    if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && shown) {
      e.preventDefault();
      foundAt = (foundAt + (e.key === 'ArrowDown' ? 1 : shown - 1)) % shown;
      drawFind();
      return;
    }
    // Enter goes to the card picked, and again to the next one, as a browser's Find does.
    if (e.key === 'Enter' && shown) {
      e.preventDefault();
      const at = e.shiftKey ? (foundAt + shown - 1) % shown : foundAt;
      goToFound(at);
      if (!e.shiftKey) { foundAt = (at + 1) % shown; drawFind(); }
      return;
    }
    // ⌘F again picks the words, so the next search can be typed straight away.
    if (bindingFor(e)?.cmd === 'find') { e.preventDefault(); input.select(); }
  });
  // A press on a result must not take the caret out of the box first.
  list.addEventListener('mousedown', e => e.preventDefault());
  list.addEventListener('click', e => {
    const row = e.target.closest('[data-i]');
    if (!row) return;
    goToFound(+row.dataset.i);
    // On a phone the box covers the board: close it to show the card.
    if (matchMedia('(max-width: 640px)').matches) closeFind();
  });
  findEl('findClose').onclick = closeFind;
  // The board changing under an open search (someone else's edit, an undo) changes what it finds.
  Atlas.on(() => { if (findOpen() && findEl('findInput').value.trim()) runFind(); });
}

// ---------------------------------------------------------------- the library
//
// The sidebar tab is for jumping between boards without leaving the one you are
// on. The full view is the Boards screen, in ui.js — there is one library and
// that is it. Both read the same cached walk, UI.lib.

const refreshLibrary = () => UI.refresh();

/** Boards whose cards point at this one. Resolved by id, so renames never break it. */
function backlinks() {
  const me = Atlas.board?.id;
  if (!me) return [];
  return UI.lib.index.filter(b => b.path !== Store.path && (b.links || []).includes(me));
}

// ---------------------------------------------------------------- boot

let settings = {};

/* A JavaScript error used to be invisible: the window simply stopped responding
   and the only way to see why was to attach a debugger to a running app. The
   shell keeps a log; this puts errors in it. */
addEventListener('error', e => {
  Store.log(`js error: ${e.message} @ ${(e.filename || '').split('/').pop()}:${e.lineno}`);
});
addEventListener('unhandledrejection', e => {
  const r = e.reason;
  Store.log('js rejection: ' + (r?.stack || r?.message || r));
});

function setReadonly(on) {
  if (!!on === !!window.READONLY) return;
  if (on) { commitEdit(); document.activeElement?.blur?.(); }
  window.READONLY = !!on;
  document.body.classList.toggle('readonly', !!on);
  document.getElementById('readonly').hidden = !on;
  if (Atlas.board) Atlas.emit();
}

/* The app's typefaces, named by the page around the frame: the same files the app
   uses, so they are usually in the browser's cache already. Cards are measured to
   lay the board out, so it waits for the text face before it opens, but never long. */
async function loadFonts(fonts) {
  const waits = [];
  for (const f of Array.isArray(fonts) ? fonts : []) {
    try {
      const face = new FontFace(String(f.family), `url(${JSON.stringify(String(f.url))})`,
        { weight: String(f.weight || 'normal'), unicodeRange: String(f.unicodeRange || 'U+0-10FFFF'), display: 'block' });
      document.fonts.add(face);
      if (f.wait) waits.push(face.load().catch(() => null));
    } catch {
      // A face that cannot be made leaves the system font in its place.
    }
  }
  await Promise.race([Promise.all(waits), new Promise(r => setTimeout(r, 1500))]);
}

/* Inside the hub the page around the frame says which board to open, keeps us
   fed with everyone else's ops and the media URLs, and sends commands from its
   header (Present, Undo…). */
async function boot() {
  Atlas.on(() => render());
  wire();
  camera.apply();
  settings = await Store.readSettings();
  UI.settings = settings;
  paintSidebar(settings.side !== 'open');
  document.getElementById('keys').hidden = false;
  document.getElementById('keysHead').onclick = () => showKeys();
  document.getElementById('keysBtn').onclick = () => showKeys();
  document.querySelectorAll('#tools [data-tool]').forEach((b) => { b.onclick = () => MENU.add(b.dataset.tool); });
  wireToolMenus();
  wireFind();
  labelShortcuts();

  Bridge.on('ops', ({ entries, initial }) => {
    // Each entry is read on its own: one damaged entry must not cost its neighbours.
    const list = [];
    for (const e of entries) {
      try { list.push({ ...e, op: JSON.parse(e.op), inv: JSON.parse(e.inv) }); }
      catch { list.push({ ...e, op: null, inv: null }); }   // receive() counts and skips it
    }
    list.initial = !!initial;
    Atlas.receive(list);
  });
  Bridge.on('media', (map) => { Store.setMedia(map); pendingReflow = true; Atlas.emit(); });
  Bridge.on('command', (cmd) => { if (typeof cmd === 'string' && Object.hasOwn(MENU, cmd)) MENU[cmd](); });
  /* One of the board's keys, pressed while the keyboard was on the page around the board (its name field had
     just been left, say). It does what it does here (boardKeys.ts in the hub). */
  Bridge.on('key', (k) => {
    if (!onBoard() || Present.on || !k || typeof k.key !== 'string') return;
    leaveText();
    const bound = bindingFor({ key: k.key, code: String(k.code ?? ''), shiftKey: !!k.shiftKey, metaKey: false, ctrlKey: false, altKey: false });
    if (bound && !bound.mod) runCommand(bound.cmd);
  });
  /* The page has just handed the keyboard back to the board (its name field was left with Enter). Focusing the
     frame puts the caret back in a card that was being written in, so the writing ends here, and the next key is
     one of the board's. */
  Bridge.on('leaveText', leaveText);
  Bridge.on('template', (tpl) => MENU.insertTemplate(tpl));
  Bridge.on('readonly', setReadonly);
  const ask = document.getElementById('askAI');
  Bridge.on('canAsk', allowed => { ask.hidden = !allowed; });
  ask.addEventListener('click', () => Bridge.tell('ask', true));
  Bridge.on('people', (list) => {
    people = Array.isArray(list) ? list : [];
    drawPeople();
  });
  Atlas.on(() => sharePicked());
  const stage = document.getElementById('stage');
  stage.addEventListener('pointermove', (e) => {
    if (e.pointerType !== 'mouse' && e.pointerType !== 'pen') return;
    const p = camera.toBoard(e.clientX, e.clientY);
    sharePointer({ x: Math.round(p.x), y: Math.round(p.y) });
  }, { passive: true });
  stage.addEventListener('pointermove', swell.move, { passive: true });
  stage.addEventListener('pointerleave', swell.hide);
  stage.addEventListener('pointerleave', () => sharePointer(null));
  Bridge.on('comments', (v) => {
    Talk.counts = new Map(Object.entries(v?.counts || {}));
    Talk.canComment = !!v?.canComment;
    drawTalk();
    Selbar.update();
  });
  // The page shows a card a comment is on.
  Bridge.on('showCard', (id) => {
    if (!Atlas.card(id)) { flash('That card is no longer on the canvas'); return; }
    Atlas.select(id, null);
    MENU.zoomSelection();
  });
  Bridge.on('boards', (list) => { UI.lib.index = list; });
  Bridge.on('flush', () => Atlas.flush());
  window.addEventListener('krnl-theme', () => Overview.schedule());
  // What the page needs to store a snapshot with the right cursor, read at the moment the snapshot is taken.
  Store.snapshotMeta = () => ({ at: Atlas.cursor, pending: Atlas.unconfirmed() });

  const hello = await Bridge.call('hello');
  Store.setMedia(hello.media);
  UI.lib.index = hello.boards || [];
  setReadonly(!hello.canEdit);
  await loadFonts(hello.fonts);
  await openBoard(hello.boardId);
  Bridge.tell('ready', true);
}

window.Atlas = Atlas;
/* Screen files load after this one, so a screen can only register itself once
   every script in the document has run. Booting on DOMContentLoaded is what
   makes Home a real screen on the first frame rather than a placeholder that
   gets swapped a moment later. */
if (document.readyState === 'loading') addEventListener('DOMContentLoaded', boot);
else boot();

/*
 * Store for the canvas inside the hub: the same surface app.js was written
 * against, backed by the page around it (bridge.js) instead of a native shell.
 */
const Store = {
  path: null, // the board id
  name: 'Untitled canvas',
  // Media name -> URL, kept current by the page (setMedia). A Map, so a name is only ever one the page sent.
  media: new Map(),

  async call(method, params) {
    return Bridge.call(method, params);
  },

  readBoard(path) {
    return Bridge.call('board.read', { path });
  },
  /** The changes the board's snapshot already holds, as history lines. Read after the board
   *  is open, so the board never waits for them. */
  readHistory(path, at) {
    return Bridge.call('board.history', { path, at });
  },
  createBoard(_parent, name, board) {
    return Bridge.call('board.create', { name, board: JSON.stringify(board) });
  },
  renameBoard(_path, name) {
    return Bridge.call('board.rename', { name });
  },
  duplicateBoard() {
    return Bridge.call('board.duplicate');
  },
  linkPreview(url) {
    return Bridge.call('link.preview', { url }).catch(() => null);
  },
  compact() {
    return Promise.resolve(null);
  },
  watch() {},
  setTitle(text) {
    Bridge.tell('title', text);
  },
  log(text) {
    if (location.hash.includes('debug')) console.debug('[canvas]', text);
  },
  /** The canvas offers "HTML widget" only where a widget can be made. Here it cannot:
   *  the files live on the desktop, so a widget added on the web could never show. */
  widgets: false,
  fileSrc() {
    return null; // local HTML widgets are a desktop feature
  },
  writeWidget() {
    return Promise.reject(new Error('Widgets are not available in the web app yet'));
  },
  revealInFinder() {},

  // ---------------------------------------------------------- the snapshot
  _saveTimer: null,
  _pendingBoard: null,
  /** Set by the canvas: the op cursor and unconfirmed-op count, read in the same
   *  moment the board is serialised, so a snapshot and its cursor always agree. */
  snapshotMeta: () => ({ at: 0, pending: 0 }),
  saveBoard(board) {
    this._pendingBoard = board;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flushBoard(), 1200);
  },
  async flushBoard() {
    clearTimeout(this._saveTimer);
    if (!this._pendingBoard) return;
    const board = this._pendingBoard;
    const meta = this.snapshotMeta();
    // Places are kept to numbers within the bound the server takes (safePlaces in app.js), as every change is.
    if (typeof safePlaces === 'function') safePlaces(board);
    const json = JSON.stringify(board, (k, v) => (k === '_w' || k === '_h' ? undefined : v));
    this._pendingBoard = null;
    // The page keeps the newest snapshot only; a failed one is not lost while nothing newer exists.
    await Bridge.call('board.save', { board: json, at: meta.at, pending: meta.pending }).catch(() => {
      if (!this._pendingBoard) this._pendingBoard = board;
    });
  },

  // ---------------------------------------------------------- the ops
  _histBuf: [],
  _inflight: new Map(),
  _histTimer: null,
  appendHistory(entry) {
    this._histBuf.push(entry);
    clearTimeout(this._histTimer);
    this._histTimer = setTimeout(() => this.flushHistory(), 120);
  },
  /* Sent ops stay in _inflight until the page acknowledges them. Ops are acknowledged
     once the page has them queued, so only a lost reply leaves one here. */
  async flushHistory() {
    clearTimeout(this._histTimer);
    if (!this._histBuf.length) return true;
    // The server takes at most 200 ops per call; send in chunks of 100.
    let ok = true;
    while (this._histBuf.length) {
      const entries = this._histBuf.splice(0, 100);
      for (const e of entries) this._inflight.set(e.hid, e);
      try {
        await Bridge.call('ops.append', { entries });
        for (const e of entries) this._inflight.delete(e.hid);
      } catch (e) {
        // Still ours: back to the front of the buffer, to go again with the next flush.
        for (const en of entries) this._inflight.delete(en.hid);
        this._histBuf = entries.concat(this._histBuf);
        ok = false;
        Bridge.tell('toast', 'Could not save that change: ' + (e && e.message));
        break;
      }
    }
    return ok;
  },
  async flushAll() {
    const [ops] = await Promise.all([this.flushHistory(), this.flushBoard()]);
    return ops;
  },
  /** Every op this canvas has not yet had acknowledged, handed over and cleared. The page
   *  keeps them in its own queue, so they survive the frame being taken down. */
  takeUnsent() {
    const out = [...this._inflight.values(), ...this._histBuf];
    this._inflight.clear();
    this._histBuf = [];
    clearTimeout(this._histTimer);
    return out;
  },
  parseHistory(text) {
    if (!text) return [];
    const out = [];
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* torn */ }
    }
    return out;
  },

  // ---------------------------------------------------------- media
  async writeMedia(base64, ext) {
    const r = await Bridge.call('media.write', { data: base64, ext });
    if (r && typeof r.name === 'string' && typeof r.url === 'string') this.media.set(r.name, r.url);
    return r;
  },
  /** Take the page's media names and links: a plain object of name -> link. */
  setMedia(map) {
    if (!map || typeof map !== 'object') return;
    for (const [name, link] of Object.entries(map)) if (typeof link === 'string') this.media.set(name, link);
  },
  /** The address a picture part shows, or null. Whether it is inline or a stored file's link, it is a
   *  picture address (Safe.image): an inline raster image, or an http(s) address. A link the page sent
   *  as a path is read against this page first. With `w`, a stored file's link asks for a copy that many
   *  pixels wide; one wider than any copy is asked for whole. */
  mediaSrc(name, w) {
    if (typeof name !== 'string' || !name) return null;
    if (name.startsWith('data:')) return Safe.image(name) || null;
    const link = this.media.get(name);
    if (typeof link !== 'string') return null;
    let href;
    try { href = new URL(link, location.href).href; } catch { return null; }
    const src = Safe.image(href) || null;
    return src && w <= 4096 && /\/api\/storage\/[^?#]+\?[^#]*token=[^#]*$/.test(src) ? `${src}&w=${w}` : src;
  },
  get relPath() { return null; },

  // ---------------------------------------------------------- local niceties
  _key: (k) => `atlas.canvas.${k}`,
  async readSidecar(name) {
    try { return localStorage.getItem(this._key(`${this.path}.${name}`)); } catch { return null; }
  },
  async writeSidecar(name, data) {
    try { localStorage.setItem(this._key(`${this.path}.${name}`), data); } catch { /* full or private */ }
  },
  async readSettings() {
    try { return JSON.parse(localStorage.getItem(this._key('settings')) || '{}'); } catch { return {}; }
  },
  writeSettings(obj) {
    try { localStorage.setItem(this._key('settings'), JSON.stringify(obj)); } catch { /* ignore */ }
  },
};
/* A real page unload takes the frame's buffers with it. Whatever has not been handed
   to the page is written down first; the page sends it on when this board next opens. */
addEventListener('pagehide', () => {
  try {
    if (!Store.path) return;
    // Typing is held as one open run until it pauses; a reload mid-word must not lose it.
    if (typeof Atlas !== 'undefined') Atlas.settleRun();
    const unsent = Store.takeUnsent();
    if (!unsent.length) return;
    const key = Store._key('outbox.' + Store.path);
    let prior = [];
    try { prior = JSON.parse(localStorage.getItem(key) || '[]'); } catch { prior = []; }
    localStorage.setItem(key, JSON.stringify(prior.concat(unsent)));
  } catch { /* storage full or disabled: nothing more can be done in an unload */ }
});

window.Store = Store;

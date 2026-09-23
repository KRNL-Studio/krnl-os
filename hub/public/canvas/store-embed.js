/*
 * Store for the canvas inside the hub: the same surface app.js was written
 * against, backed by the page around it (bridge.js) instead of a native shell.
 */
const Store = {
  native: true, // themes are built in here; nothing is written to disk
  path: null, // the board id
  name: 'Untitled board',
  media: {}, // media name -> URL, kept current by the page

  async call(method, params) {
    if (method === 'themes.list') return [];
    if (method === 'themes.write' || method === 'themes.delete' || method === 'themes.reveal') return null;
    return Bridge.call(method, params);
  },

  readBoard(path) {
    return Bridge.call('board.read', { path });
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
  saveBoard(board) {
    this._pendingBoard = board;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flushBoard(), 1200);
  },
  async flushBoard() {
    clearTimeout(this._saveTimer);
    if (!this._pendingBoard) return;
    const json = JSON.stringify(this._pendingBoard, (k, v) => (k === '_w' || k === '_h' ? undefined : v));
    this._pendingBoard = null;
    await Bridge.call('board.save', { board: json }).catch(() => {});
  },

  // ---------------------------------------------------------- the ops
  _histBuf: [],
  _histTimer: null,
  appendHistory(entry) {
    this._histBuf.push(entry);
    clearTimeout(this._histTimer);
    this._histTimer = setTimeout(() => this.flushHistory(), 120);
  },
  async flushHistory() {
    clearTimeout(this._histTimer);
    if (!this._histBuf.length) return;
    const entries = this._histBuf;
    this._histBuf = [];
    await Bridge.call('ops.append', { entries }).catch((e) => {
      this._histBuf = entries.concat(this._histBuf);
      Bridge.tell('toast', 'Could not save that change: ' + e.message);
    });
  },
  async flushAll() {
    await Promise.all([this.flushHistory(), this.flushBoard()]);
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
    if (r && r.url) this.media[r.name] = r.url;
    return r;
  },
  mediaSrc(name) {
    if (!name) return null;
    if (name.startsWith('data:')) return name;
    return this.media[name] || null;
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
window.Store = Store;

/* Atlas — storage.
 *
 * Files are the truth. This is the only module that knows where anything lives,
 * and in the app it does not touch disk itself: it calls the shell, which owns
 * the filesystem. See SPEC.md §13.
 *
 * A browser fallback backs onto localStorage so the app can be developed and
 * verified outside the bundle. It mimics the same API, so nothing above this
 * layer knows or cares which one is running.
 */

const NATIVE = !!window.__atlasNative;

const Store = {
  native: NATIVE,
  path: null,          // current board package path
  name: 'Untitled board',

  // ---------------------------------------------------------------- bridge

  async call(method, params) {
    if (NATIVE) return window.atlasCall(method, params);
    return Fallback[method] ? Fallback[method](params || {}) : null;
  },

  // ---------------------------------------------------------------- library

  listLibrary() { return this.call('library.list'); },
  index() { return this.call('library.index'); },
  writeWidget(name, html) { return this.call('widget.write', { path: this.path, name, html }); },
  linkPreview(url) { return this.call('link.preview', { url }); },
  compact(keep, snapshot) { return this.call('history.compact', { path: this.path, keep, snapshot }); },
  fileSrc(rel) {
    const base = this.relPath;
    return base ? 'atlas-media:///' + encodeURI(base + '/' + rel) : null;
  },
  createFolder(parent, name) { return this.call('folder.create', { parent, name }); },
  revealInFinder(path) { return this.call('library.reveal', { path }); },

  async createBoard(parent, name, board) {
    const r = await this.call('board.create', { parent, name, board: JSON.stringify(board) });
    return r;
  },
  readBoard(path) { return this.call('board.read', { path }); },
  renameBoard(path, name) { return this.call('board.rename', { path, name }); },
  duplicateBoard(path) { return this.call('board.duplicate', { path }); },
  trashBoard(path) { return this.call('board.trash', { path }); },
  moveBoard(path, parent) { return this.call('board.move', { path, parent }); },
  watch(path) { return this.call('watch', { path }); },
  setTitle(text) { return this.call('title', { text }); },
  log(text) { return this.call('log', { text: String(text) }); },

  // Derived, disposable, and kept beside the board so reopening does not have to
  // lay out every card again.
  readSidecar(name) { return this.call('sidecar.read', { path: this.path, name }); },
  writeSidecar(name, data) { return this.call('sidecar.write', { path: this.path, name, data }); },

  // ---------------------------------------------------------------- board writes
  //
  // board.json is a materialised cache of the log. It is written on a debounce;
  // history is appended promptly, because that is the durable record.

  _saveTimer: null,
  _pendingBoard: null,

  saveBoard(board) {
    if (!this.path) return;
    this._pendingBoard = board;
    clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => this.flushBoard(), 500);
  },

  async flushBoard() {
    clearTimeout(this._saveTimer);
    if (!this.path || !this._pendingBoard) return;
    const json = JSON.stringify(this._pendingBoard);
    this._pendingBoard = null;
    await this.call('board.save', { path: this.path, board: json });
  },

  // ---------------------------------------------------------------- history
  //
  // Append-only, one operation per line. Buffered for a beat so a burst of
  // typing is one write rather than fifty, then flushed.

  _histBuf: [],
  _histTimer: null,
  historyBytes: 0,

  appendHistory(entry) {
    if (!this.path) return;
    this._histBuf.push(JSON.stringify(entry));
    clearTimeout(this._histTimer);
    this._histTimer = setTimeout(() => this.flushHistory(), 350);
  },

  async flushHistory() {
    clearTimeout(this._histTimer);
    if (!this.path || !this._histBuf.length) return;
    const lines = this._histBuf;
    this._histBuf = [];
    this.historyBytes += lines.reduce((n, l) => n + l.length + 1, 0);
    await this.call('history.append', { path: this.path, lines });
  },

  /* Never let a failed save stop you leaving a board.
   *
   * Opening a board flushes the one you are leaving first, and if that board's
   * folder has been deleted underneath the app the write rejects — so the open
   * never ran and the app sat on a board that no longer existed, with no way
   * out and nothing said. There is nothing to rescue by refusing: the place the
   * writes were going is gone. */
  async flushAll() {
    const results = await Promise.allSettled([this.flushHistory(), this.flushBoard()]);
    const failed = results.filter(r => r.status === 'rejected');
    if (failed.length) {
      this.log('flush failed on leaving a board: ' +
        failed.map(f => String(f.reason?.message || f.reason)).join('; ')).catch(() => {});
    }
    return failed.length === 0;
  },

  parseHistory(text) {
    if (!text) return [];
    const out = [];
    for (const line of text.split('\n')) {
      const s = line.trim();
      if (!s) continue;
      try { out.push(JSON.parse(s)); } catch { /* a torn last line is not fatal */ }
    }
    return out;
  },

  // ---------------------------------------------------------------- media
  //
  // Files are written into the board package and referenced by name. The page is
  // sandboxed to the app bundle and cannot read ~/Atlas directly, so images are
  // served over the private atlas-media scheme rather than inlined as base64.

  async writeMedia(base64, ext) {
    if (!this.path) return null;
    return this.call('media.write', { path: this.path, data: base64, ext });
  },

  /** The board package's path relative to the library root. */
  get relPath() {
    const root = window.__atlasRoot;
    if (!root || !this.path) return null;
    return this.path.startsWith(root) ? this.path.slice(root.length).replace(/^\/+/, '') : null;
  },

  mediaSrc(name) {
    if (!name) return null;
    if (name.startsWith('data:')) return name;          // browser fallback
    const rel = this.relPath;
    if (!rel) return null;
    return 'atlas-media:///' + encodeURI(rel + '/media/' + name);
  },

  // ---------------------------------------------------------------- settings

  async readSettings() {
    try { return JSON.parse(await this.call('settings.read') || '{}'); } catch { return {}; }
  },
  writeSettings(obj) { return this.call('settings.write', { data: JSON.stringify(obj) }); },
};

/* ---------------------------------------------------------------- browser fallback
 *
 * Enough of the same shape to run and be tested in a plain browser. Boards live
 * under localStorage keys; paths are synthetic but behave like paths.
 */

const Fallback = {
  _all() { try { return JSON.parse(localStorage.getItem('atlas.library') || '{}'); } catch { return {}; } },
  _put(all) { localStorage.setItem('atlas.library', JSON.stringify(all)); },

  'library.list'() {
    const all = Fallback._all();
    const entries = Object.entries(all).map(([path, b]) => ({
      type: 'board', id: b.id || '', name: b.name, path,
      cards: (JSON.parse(b.board || '{}').cards || []).length,
      modified: b.modified || Date.now(), hasPreview: false,
    }));
    return { root: '(browser)', entries };
  },
  'folder.create'({ name }) { return { path: '/' + name }; },
  'board.create'({ name, board }) {
    const all = Fallback._all();
    let path = '/' + (name || 'Untitled board'), n = 2;
    while (all[path]) path = '/' + name + ' ' + n++;
    all[path] = { name, board, history: '', modified: Date.now() };
    Fallback._put(all);
    return { path, name };
  },
  'board.read'({ path }) {
    const b = Fallback._all()[path];
    return b ? { path, name: b.name, board: b.board, history: b.history || '' }
             : { path, name: 'Untitled board', board: 'null', history: '' };
  },
  'board.save'({ path, board }) {
    const all = Fallback._all();
    if (!all[path]) all[path] = { name: path.slice(1), history: '' };
    all[path].board = board; all[path].modified = Date.now();
    Fallback._put(all); return true;
  },
  'history.append'({ path, lines }) {
    const all = Fallback._all();
    if (!all[path]) all[path] = { name: path.slice(1), board: 'null', history: '' };
    all[path].history = (all[path].history || '') + lines.join('\n') + '\n';
    Fallback._put(all); return true;
  },
  'board.rename'({ path, name }) {
    const all = Fallback._all(); const b = all[path]; if (!b) return { path, name };
    delete all[path]; const np = '/' + name; b.name = name; all[np] = b;
    Fallback._put(all); return { path: np, name };
  },
  'board.duplicate'({ path }) {
    const all = Fallback._all(); const b = all[path]; if (!b) return { path };
    const np = path + ' copy';
    all[np] = { ...b, name: b.name + ' copy', modified: Date.now() };
    Fallback._put(all); return { path: np, name: all[np].name };
  },
  'board.trash'({ path }) {
    const all = Fallback._all(); delete all[path]; Fallback._put(all); return { restore: null };
  },
  'board.move'({ path }) { return { path }; },
  'media.write'({ data, ext }) { return { name: 'data:image/' + (ext === 'jpg' ? 'jpeg' : ext) + ';base64,' + data }; },
  'settings.read'() { return localStorage.getItem('atlas.settings') || '{}'; },
  'settings.write'({ data }) { localStorage.setItem('atlas.settings', data); return true; },
  'watch'() { return true; },
  'title'() { return true; },
  'library.reveal'() { return true; },
  'sidecar.read'({ name }) { return localStorage.getItem('atlas.sidecar.' + name) || ''; },
  'sidecar.write'({ name, data }) { localStorage.setItem('atlas.sidecar.' + name, data); return true; },
  'library.index'() {
    return Object.entries(Fallback._all()).map(([path, b]) => {
      let obj = {}; try { obj = JSON.parse(b.board || '{}'); } catch {}
      return { id: obj.id || '', name: b.name, path, folder: '', links: [],
               text: JSON.stringify(obj).toLowerCase() };
    });
  },
  'widget.write'({ name }) { return { name }; },
  'link.preview'({ url }) { try { const u = new URL(url); return { title: u.hostname + u.pathname, description: '', host: u.hostname, url }; } catch { return { title: url, description: '', host: '', url }; } },
  'history.compact'() { return { compacted: 0 }; },
};

window.Store = Store;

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

  // ---------------------------------------------------------------- workspace
  //
  // Projects, tasks and messages: one append-only log for the whole library,
  // shared with the agents. work.js is the only thing above this that uses it.

  readWork() { return this.call('work.read'); },
  appendWork(lines) { return this.call('work.append', { lines }); },
  /** `snapshot` is one whole JSONL line: the compacted log, complete. */
  compactWork(snapshot) { return this.call('work.compact', { snapshot }); },

  // ---------------------------------------------------------------- notes

  createNote(parent, name, text) { return this.call('note.create', { parent: parent ?? null, name, text: text || '' }); },
  readNote(path) { return this.call('note.read', { path }); },
  saveNote(path, text) { return this.call('note.save', { path, text }); },
  watchNote(path) { return this.call('note.watch', { path }); },
  /** Media goes into whichever package you name — a note has a media/ folder too. */
  writeMediaTo(path, base64, ext) { return this.call('media.write', { path, data: base64, ext }); },
  /** One file back out of a package's media/ folder, for uploading to a share.
   *  `{ data (base64), mime, bytes }`, or null when there is no such file. */
  readMedia(path, name) { return this.call('media.read', { path, name }); },

  // ---------------------------------------------------------------- sharing

  shareConfig() { return this.call('share.config'); },
  readShares() { return this.call('shares.read'); },
  writeShares(data) { return this.call('shares.write', { data }); },
  clipboard(text) { return this.call('clipboard.write', { text }); },
  openURL(url) { return this.call('open.url', { url }); },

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

  /* Paths are synthetic but behave like paths, extensions included: the rest of
     the app tells a board from a note by the extension on its package, and a
     fallback that dropped them would be a different app to test against. */
  _unique(all, dir, name, ext) {
    const at = n => (dir === '/' ? '' : dir) + '/' + n + (ext ? '.' + ext : '');
    let path = at(name), n = 2;
    while (all[path]) path = at(name + ' ' + n++);
    return path;
  },
  _dirOf(path) { const i = path.lastIndexOf('/'); return i <= 0 ? '/' : path.slice(0, i); },
  _nameOf(path) { return path.slice(path.lastIndexOf('/') + 1).replace(/\.(atlas|note)$/, ''); },
  _entry(path, e) {
    if (e.type === 'note') {
      return { type: 'note', name: e.name, path,
               modified: e.modified || Date.now(),
               words: String(e.text || '').split(/\s+/).filter(Boolean).length };
    }
    let cards = 0;
    try { cards = (JSON.parse(e.board || '{}').cards || []).length; } catch {}
    return { type: 'board', id: e.id || '', name: e.name, path, cards,
             modified: e.modified || Date.now(), hasPreview: false };
  },

  'library.list'() {
    const all = Fallback._all();
    const kids = dir => Object.entries(all)
      .filter(([path]) => Fallback._dirOf(path) === dir)
      .sort((a, b) => (a[0] < b[0] ? -1 : 1))
      .map(([path, e]) => e.type === 'folder'
        ? { type: 'folder', name: e.name, path, children: kids(path) }
        : Fallback._entry(path, e));
    return { root: '(browser)', entries: kids('/') };
  },
  'folder.create'({ parent, name }) {
    const all = Fallback._all();
    const path = Fallback._unique(all, parent || '/', name || 'New folder', '');
    all[path] = { type: 'folder', name: Fallback._nameOf(path), modified: Date.now() };
    Fallback._put(all);
    return { path };
  },
  'board.create'({ parent, name, board }) {
    const all = Fallback._all();
    const path = Fallback._unique(all, parent || '/', name || 'Untitled board', 'atlas');
    all[path] = { type: 'board', name: Fallback._nameOf(path), board, history: '', modified: Date.now() };
    Fallback._put(all);
    return { path, name: all[path].name };
  },
  'board.read'({ path }) {
    const b = Fallback._all()[path];
    return b ? { path, name: b.name, board: b.board, history: b.history || '' }
             : { path, name: 'Untitled board', board: 'null', history: '' };
  },
  'board.save'({ path, board }) {
    const all = Fallback._all();
    if (!all[path]) all[path] = { type: 'board', name: Fallback._nameOf(path), history: '' };
    all[path].board = board; all[path].modified = Date.now();
    Fallback._put(all); return true;
  },
  'history.append'({ path, lines }) {
    const all = Fallback._all();
    if (!all[path]) all[path] = { type: 'board', name: Fallback._nameOf(path), board: 'null', history: '' };
    all[path].history = (all[path].history || '') + lines.join('\n') + '\n';
    Fallback._put(all); return true;
  },
  'board.rename'({ path, name }) {
    const all = Fallback._all(); const b = all[path]; if (!b) return { path, name };
    const ext = (path.match(/\.(atlas|note)$/) || [, ''])[1];
    delete all[path];
    const np = Fallback._unique(all, Fallback._dirOf(path), name, ext);
    b.name = Fallback._nameOf(np); all[np] = b;
    Fallback._put(all); return { path: np, name: b.name };
  },
  'board.duplicate'({ path }) {
    const all = Fallback._all(); const b = all[path]; if (!b) return { path };
    const ext = (path.match(/\.(atlas|note)$/) || [, ''])[1];
    const np = Fallback._unique(all, Fallback._dirOf(path), b.name + ' copy', ext);
    all[np] = { ...b, name: Fallback._nameOf(np), modified: Date.now() };
    Fallback._put(all); return { path: np, name: all[np].name };
  },
  'board.trash'({ path }) {
    const all = Fallback._all(); delete all[path]; Fallback._put(all); return { restore: null };
  },
  'board.move'({ path, parent }) {
    const all = Fallback._all(); const b = all[path]; if (!b) return { path };
    const ext = (path.match(/\.(atlas|note)$/) || [, ''])[1];
    delete all[path];
    const np = Fallback._unique(all, parent || '/', b.name, ext);
    all[np] = b; Fallback._put(all); return { path: np };
  },
  'media.write'({ data, ext }) { return { name: 'data:image/' + (ext === 'jpg' ? 'jpeg' : ext) + ';base64,' + data }; },
  /* The fallback never writes a media file: `media.write` hands back a data URL
     and the name IS the image, so there is nothing on disk to read back. */
  'media.read'() { return null; },

  // ---------------------------------------------------------------- workspace

  'work.read'() { return { text: localStorage.getItem('atlas.work') || '' }; },
  'work.append'({ lines }) {
    if (!lines || !lines.length) return true;
    localStorage.setItem('atlas.work', (localStorage.getItem('atlas.work') || '') + lines.join('\n') + '\n');
    return true;
  },
  'work.compact'({ snapshot }) {
    localStorage.setItem('atlas.work', snapshot.endsWith('\n') ? snapshot : snapshot + '\n');
    return true;
  },

  // ---------------------------------------------------------------- notes

  'note.create'({ parent, name, text }) {
    const all = Fallback._all();
    const path = Fallback._unique(all, parent || '/', name || 'Untitled note', 'note');
    all[path] = { type: 'note', name: Fallback._nameOf(path), text: text || '', modified: Date.now() };
    Fallback._put(all);
    return { path, name: all[path].name };
  },
  'note.read'({ path }) {
    const n = Fallback._all()[path];
    return { path, name: n ? n.name : Fallback._nameOf(path),
             text: n ? (n.text || '') : '', modified: n?.modified || Date.now() };
  },
  'note.save'({ path, text }) {
    const all = Fallback._all();
    if (!all[path]) all[path] = { type: 'note', name: Fallback._nameOf(path) };
    all[path].type = 'note'; all[path].text = text; all[path].modified = Date.now();
    Fallback._put(all); return true;
  },
  'note.watch'() { return true; },

  // ---------------------------------------------------------------- sharing
  //
  // No endpoint in the browser unless one was put there by hand, which is how a
  // share can be developed without a Mac build.

  'share.config'() { return localStorage.getItem('atlas.share') || null; },
  'shares.read'() { return localStorage.getItem('atlas.shares') || '[]'; },
  'shares.write'({ data }) { localStorage.setItem('atlas.shares', data); return true; },
  'clipboard.write'({ text }) { try { navigator.clipboard?.writeText(text); } catch {} return true; },
  'open.url'({ url }) { if (/^https?:/i.test(url)) window.open(url, '_blank', 'noopener'); return true; },
  'settings.read'() { return localStorage.getItem('atlas.settings') || '{}'; },
  'settings.write'({ data }) { localStorage.setItem('atlas.settings', data); return true; },
  'watch'() { return true; },
  'title'() { return true; },
  'library.reveal'() { return true; },
  'sidecar.read'({ name }) { return localStorage.getItem('atlas.sidecar.' + name) || ''; },
  'sidecar.write'({ name, data }) { localStorage.setItem('atlas.sidecar.' + name, data); return true; },
  'library.index'() {
    return Object.entries(Fallback._all())
      .filter(([, e]) => e.type !== 'folder')
      .map(([path, e]) => {
        if (e.type === 'note') {
          return { kind: 'note', id: '', name: e.name, path, folder: Fallback._dirOf(path), links: [],
                   text: (e.name + '\n' + (e.text || '')).toLowerCase() };
        }
        let obj = {}; try { obj = JSON.parse(e.board || '{}'); } catch {}
        return { kind: 'board', id: obj.id || '', name: e.name, path, folder: Fallback._dirOf(path), links: [],
                 text: JSON.stringify(obj).toLowerCase() };
      });
  },
  'widget.write'({ name }) { return { name }; },
  'link.preview'({ url }) { try { const u = new URL(url); return { title: u.hostname + u.pathname, description: '', host: u.hostname, url }; } catch { return { title: url, description: '', host: '', url }; } },
  'history.compact'() { return { compacted: 0 }; },
};

window.Store = Store;

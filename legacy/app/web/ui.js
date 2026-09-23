/* Atlas — the navigation shell.
 *
 * The app opens on Home and everything else is one key away: a left rail for the
 * five places, ⌘K for anything by name, ⌃⌥Space for a text field with nothing in
 * it. Screens are registered here and mounted into #screen; the canvas is one of
 * them, and its chrome is only on screen while a board is the route.
 *
 * Nothing here knows what a task or a note looks like. A screen file registers a
 * name and gets an element; this file owns the rail, the router, the palette, the
 * capture overlay and the small set of things every screen needs so that five
 * people building five screens do not each invent a dialog.
 *
 * Screens that have not been written yet still route: an unregistered name draws
 * a placeholder, and the screen file replaces it the moment it loads.
 */

const UI = {
  route: { name: 'home', params: {} },
  screens: {},
  settings: {},          // whatever app.js read out of settings.json
  el: null,              // #screen

  // ---------------------------------------------------------------- text

  esc: t => String(t ?? '').replace(/[&<>"]/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m])),

  /** '3m ago'. Deliberately coarse: exact times are noise in a list. */
  ago(t) {
    if (!t) return '';
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return Math.round(s / 60) + 'm ago';
    if (s < 86400) return Math.round(s / 3600) + 'h ago';
    if (s < 604800) return Math.round(s / 86400) + 'd ago';
    return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  },

  /* Today is whatever work-core.js says it is, everywhere, so a date the app
     writes and a date a selector compares cannot disagree. */
  today: () => WorkCore.today(),

  /** Shift an ISO day by n days. */
  addDays(iso, n) {
    const d = new Date(iso + 'T00:00:00Z');
    d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  },

  /** 'Today' / 'Tomorrow' / 'Mon 22 Sep' — a due date as you would say it. */
  day(iso) {
    if (!iso) return '';
    const today = UI.today();
    if (iso === today) return 'Today';
    if (iso === UI.addDays(today, 1)) return 'Tomorrow';
    if (iso === UI.addDays(today, -1)) return 'Yesterday';
    const d = new Date(iso + 'T00:00:00Z');
    if (isNaN(d)) return iso;
    const out = d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' });
    return d.getUTCFullYear() === new Date().getFullYear() ? out : out + ' ' + d.getUTCFullYear();
  },

  overdue: iso => !!iso && iso < WorkCore.today(),

  /** One element from a template string. */
  h(html) { const d = document.createElement('div'); d.innerHTML = String(html).trim(); return d.firstElementChild; },

  // ---------------------------------------------------------------- library
  //
  // One cached walk of ~/Atlas, shared by the rail, the palette, the boards
  // screen and anything else that needs to list files. Refreshed when something
  // changes it, never on a timer.

  lib: {
    root: '',
    entries: [],         // the tree, as library.list returns it
    flat: [],            // every board and note, with { depth, folder }
    folders: [],
    index: [],           // library.index: { kind, id, name, path, folder, text }
    at: 0,

    async refresh() {
      const tree = await Store.listLibrary();
      this.root = tree?.root || '';
      this.entries = tree?.entries || [];
      const flat = [], folders = [];
      (function walk(list, depth, folder) {
        for (const e of list) {
          if (e.type === 'folder') {
            folders.push({ ...e, depth });
            walk(e.children || [], depth + 1, e.path);
          } else flat.push({ ...e, depth, folder });
        }
      })(this.entries, 0, null);
      this.flat = flat;
      this.folders = folders;
      this.index = (await Store.index()) || [];
      this.at = Date.now();
      return this;
    },

    boards() { return this.flat.filter(e => e.type === 'board'); },
    notes() { return this.flat.filter(e => e.type === 'note'); },
    recent(n = 6) { return this.flat.slice().sort((a, b) => b.modified - a.modified).slice(0, n); },
    find(path) { return this.flat.find(e => e.path === path) || null; },

    /** Names first, then every word in every board and note. */
    search(q, type) {
      const s = (q || '').trim().toLowerCase();
      let list = type ? this.flat.filter(e => e.type === type) : this.flat;
      if (!s) return list.slice().sort((a, b) => b.modified - a.modified);
      const deep = new Set(this.index.filter(i => i.text && i.text.includes(s)).map(i => i.path));
      return list.filter(e => e.name.toLowerCase().includes(s) || deep.has(e.path))
                 .sort((a, b) => {
                   const an = a.name.toLowerCase().startsWith(s), bn = b.name.toLowerCase().startsWith(s);
                   if (an !== bn) return an ? -1 : 1;
                   return b.modified - a.modified;
                 });
    },
  },

  // ---------------------------------------------------------------- screens

  /** A screen is `{ title, mount(el, params), unmount?(), onWork?(), keys?(e) }`.
   *  `title` may be a string or a function. `keys` returns true when it has
   *  handled the event. */
  register(name, def) {
    this.screens[name] = def;
    // Scripts load after this file, so a screen can arrive after its route has
    // already been mounted as a placeholder. Swap it in rather than making the
    // user navigate away and back.
    if (this.route.name === name && this._mounted && this._mounted._placeholder) {
      this.go(name, this.route.params, { force: true });
    }
  },

  _mounted: null,

  go(name, params = {}, opts = {}) {
    name = name || 'home';
    const def = this.screens[name] || placeholder(name);
    const same = this.route.name === name &&
                 JSON.stringify(this.route.params || {}) === JSON.stringify(params || {});
    if (same && this._mounted && !opts.force) return;

    if (this._mounted && this._mounted.unmount) {
      try { this._mounted.unmount(); } catch (e) { Store.log('unmount ' + this.route.name + ': ' + e); }
    }
    this.route = { name, params: params || {} };
    this._mounted = def;
    document.body.dataset.route = name;

    const el = this.el;
    el.innerHTML = '';
    el.scrollTop = 0;
    el.dataset.screen = name;
    closeAllOverlays();
    try { def.mount(el, this.route.params); }
    catch (e) { Store.log('mount ' + name + ': ' + (e?.stack || e)); el.innerHTML = fail(name, e); }

    drawRail();
    const t = typeof def.title === 'function' ? def.title(this.route.params) : def.title;
    if (name !== 'board') Store.setTitle(t ? 'Atlas — ' + t : 'Atlas');
    this._fire(this._routeHooks, this.route);
    return true;
  },

  /* Hooks for code that is not a screen and so has no mount to hang off — the
     share button in the canvas chrome is the one caller. A screen should still
     use its own `onLibrary`; these are for everything outside #screen. */
  _routeHooks: [],
  _libHooks: [],
  onRoute(fn) { this._routeHooks.push(fn); return () => { this._routeHooks = this._routeHooks.filter(f => f !== fn); }; },
  onLibrary(fn) { this._libHooks.push(fn); return () => { this._libHooks = this._libHooks.filter(f => f !== fn); }; },
  _fire(list, arg) {
    for (const f of list.slice()) { try { f(arg); } catch (e) { Store.log('ui hook: ' + e); } }
  },

  /** Every mounted screen hears about workspace changes; the rail always does. */
  onWork() {
    drawRail();
    if (this._mounted && this._mounted.onWork) {
      try { this._mounted.onWork(); } catch (e) { Store.log('onWork ' + this.route.name + ': ' + e); }
    }
  },

  /** Re-walk the library and redraw whatever is showing it. */
  async refresh() {
    await this.lib.refresh();
    if (this._mounted && this._mounted.onLibrary) {
      try { this._mounted.onLibrary(); } catch (e) { Store.log('onLibrary: ' + e); }
    }
    this._fire(this._libHooks);
  },
};

// ---------------------------------------------------------------- placeholder

function placeholder(name) {
  return {
    _placeholder: true,
    title: name[0].toUpperCase() + name.slice(1),
    mount(el) {
      el.innerHTML = `
        <header class="shead"><h1>${UI.esc(name[0].toUpperCase() + name.slice(1))}</h1></header>
        <div class="empty"><b>Coming</b><p>This screen has not been built yet.</p></div>`;
    },
  };
}

function fail(name, e) {
  return `<header class="shead"><h1>${UI.esc(name)}</h1></header>
    <div class="empty"><b>That screen did not open</b><p>${UI.esc(e?.message || e)}</p></div>`;
}

// ---------------------------------------------------------------- the rail

const RAIL = [
  { route: 'home',   label: 'Home',   icon: '◇', key: '1' },
  { route: 'inbox',  label: 'Inbox',  icon: '◎', key: '2' },
  { route: 'tasks',  label: 'Tasks',  icon: '☑', key: '3' },
  { route: 'notes',  label: 'Notes',  icon: '▤', key: '4' },
  { route: 'boards', label: 'Boards', icon: '▦', key: '5' },
];

/* Counts people act on, and nothing else. A badge on every row is a row of
   numbers nobody reads. */
function railBadges() {
  const s = Work.state;
  const inbox = WorkCore.sel.needsMe(s).length;
  const today = WorkCore.sel.today(s).length;
  return { inbox, tasks: today };
}

function drawRail() {
  const rail = document.getElementById('rail');
  if (!rail) return;
  const badges = railBadges();
  const projects = WorkCore.sel.projects(Work.state).filter(p => p.status === 'active');
  const here = UI.route;

  rail.innerHTML = `
    <div class="rail-top">
      ${RAIL.map(r => `
        <button class="rail-item ${here.name === r.route ? 'on' : ''}" data-go="${r.route}" title="${UI.esc(r.label)} (⌘${r.key})">
          <span class="rail-ico">${r.icon}</span>
          <span class="rail-label">${UI.esc(r.label)}</span>
          ${badges[r.route] ? `<span class="rail-badge">${badges[r.route]}</span>` : ''}
        </button>`).join('')}
    </div>
    ${projects.length ? `<div class="rail-group">
      <div class="rail-head">Projects</div>
      ${projects.map(p => `
        <button class="rail-item sub ${here.name === 'project' && here.params.id === p.id ? 'on' : ''}"
                data-project="${UI.esc(p.id)}" title="${UI.esc(p.name)}">
          <span class="rail-dot" style="background:${p.color ? UI.esc(p.color) : 'var(--ink-3)'}"></span>
          <span class="rail-label">${UI.esc(p.name)}</span>
        </button>`).join('')}
    </div>` : ''}
    <div class="rail-foot">
      <button class="rail-item" data-capture title="Quick capture (⌃⌥Space)">
        <span class="rail-ico">＋</span><span class="rail-label">Capture</span>
      </button>
      <button class="rail-item" data-palette title="Go to anything (⌘K)">
        <span class="rail-ico">⌕</span><span class="rail-label">Search</span>
      </button>
      <div id="railsync"></div>
    </div>`;
  UI.syncPaint();
}

/* Cloud sync (sync.js) is plumbing, and plumbing you can see is plumbing that is
   leaking — so it writes nothing here while it is healthy. The rail only lends
   it the corner and repaints it whenever the rail itself is redrawn. */
UI.syncPaint = function () {
  const el = document.getElementById('railsync');
  if (el) el.innerHTML = (window.Sync && Sync.railHTML) ? Sync.railHTML() : '';
};

function wireRail() {
  document.getElementById('rail').addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.dataset.go) UI.go(b.dataset.go);
    else if (b.dataset.project) UI.go('project', { id: b.dataset.project });
    else if (b.hasAttribute('data-capture')) UI.capture.open();
    else if (b.hasAttribute('data-palette')) UI.palette.open();
  });
}

// ---------------------------------------------------------------- toasts

UI.toast = function (msg, opts = {}) {
  const host = document.getElementById('toasts');
  if (!host) return;
  const el = UI.h(`<div class="toast">${UI.esc(msg)}${
    opts.action ? `<button class="tact">${UI.esc(opts.action.label)}</button>` : ''}</div>`);
  host.appendChild(el);
  const kill = () => { el.classList.add('out'); setTimeout(() => el.remove(), 140); };
  if (opts.action) el.querySelector('.tact').onclick = () => { kill(); opts.action.run(); };
  setTimeout(kill, opts.ms || (opts.action ? 5200 : 2600));
  return el;
};

// ---------------------------------------------------------------- modals
//
// Native confirm() and prompt() stop the world, cannot be styled, and in a
// WKWebView need a delegate on the Swift side to appear at all. These are plain
// DOM and return a promise, so an answer is just an await.

let modalClose = null;

function modal(html, wire) {
  return new Promise(resolve => {
    const host = document.getElementById('modal');
    host.innerHTML = `<div class="ovl"><div class="modalbox">${html}</div></div>`;
    host.hidden = false;
    const done = v => {
      if (modalClose !== done) return;
      modalClose = null;
      host.hidden = true; host.innerHTML = '';
      resolve(v);
    };
    modalClose = done;
    host.querySelector('.ovl').addEventListener('pointerdown', e => {
      if (e.target.classList.contains('ovl')) done(null);
    });
    wire(host.querySelector('.modalbox'), done);
  });
}

UI.confirm = function (msg, opts = {}) {
  return modal(`
    <p class="modaltext">${UI.esc(msg)}</p>
    <div class="modalacts">
      <button class="b" data-no>${UI.esc(opts.cancel || 'Cancel')}</button>
      <button class="b ${opts.danger ? 'danger' : 'primary'}" data-yes>${UI.esc(opts.ok || 'OK')}</button>
    </div>`, (box, done) => {
    box.querySelector('[data-no]').onclick = () => done(false);
    box.querySelector('[data-yes]').onclick = () => done(true);
    box.querySelector('[data-yes]').focus();
  }).then(v => v === true);
};

UI.prompt = function (label, value = '', opts = {}) {
  return modal(`
    <label class="modaltext">${UI.esc(label)}</label>
    <input class="inp" value="${UI.esc(value)}" spellcheck="false">
    <div class="modalacts">
      <button class="b" data-no>Cancel</button>
      <button class="b primary" data-yes>${UI.esc(opts.ok || 'Save')}</button>
    </div>`, (box, done) => {
    const input = box.querySelector('input');
    const ok = () => done(input.value.trim() ? input.value.trim() : null);
    box.querySelector('[data-no]').onclick = () => done(null);
    box.querySelector('[data-yes]').onclick = ok;
    input.onkeydown = e => {
      if (e.key === 'Enter') { e.preventDefault(); ok(); }
      if (e.key === 'Escape') { e.preventDefault(); done(null); }
    };
    input.focus(); input.select();
  });
};

// ---------------------------------------------------------------- popover menu

let popClose = null;

/** A menu beside something: `[{ label, run, danger?, checked?, sep? }]`. */
UI.menu = function (anchor, items) {
  closePop();
  const host = document.getElementById('popover');
  host.innerHTML = `<div class="pop">${items.map((it, i) => it.sep
    ? '<div class="popsep"></div>'
    : `<button class="popitem ${it.danger ? 'danger' : ''} ${it.checked ? 'on' : ''}" data-i="${i}">
         <span>${UI.esc(it.label)}</span>${it.hint ? `<i>${UI.esc(it.hint)}</i>` : ''}</button>`).join('')}</div>`;
  host.hidden = false;

  const pop = host.querySelector('.pop');
  const r = anchor.getBoundingClientRect();
  // Open below and left-aligned, unless that runs off the window.
  const w = pop.offsetWidth, h = pop.offsetHeight;
  let x = Math.min(r.left, innerWidth - w - 10);
  let y = r.bottom + 5;
  if (y + h > innerHeight - 10) y = Math.max(10, r.top - h - 5);
  pop.style.left = Math.max(10, x) + 'px';
  pop.style.top = y + 'px';

  pop.onclick = e => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    const it = items[+b.dataset.i];
    closePop();
    it.run?.();
  };
  popClose = () => { host.hidden = true; host.innerHTML = ''; popClose = null; };
  // A press anywhere else closes it, including on the button that opened it.
  setTimeout(() => addEventListener('pointerdown', onceAway, true), 0);
};

function onceAway(e) {
  if (e.target.closest('.pop')) return;
  removeEventListener('pointerdown', onceAway, true);
  closePop();
}
function closePop() { removeEventListener('pointerdown', onceAway, true); popClose?.(); }

// ---------------------------------------------------------------- palette

UI.palette = {
  providers: [],
  commands: [],
  open_: false,

  /** provider(query) -> [{ title, hint, icon, run }] */
  add(fn) { this.providers.push(fn); return fn; },

  /** A named thing ⌘K can do. Cheaper than writing a provider for one command. */
  command(title, run, hint) { this.commands.push({ title, run, hint }); },

  open(prefill = '') {
    UI.capture.close();               // one overlay at a time, always
    const box = document.getElementById('palette');
    box.hidden = false;
    this.open_ = true;
    const input = box.querySelector('input');
    input.value = prefill;
    this.draw();
    input.focus(); input.select();
  },

  close() {
    const box = document.getElementById('palette');
    box.hidden = true;
    this.open_ = false;
  },

  results: [],
  at: 0,

  draw() {
    const box = document.getElementById('palette');
    const q = box.querySelector('input').value.trim();
    let out = [];
    for (const p of this.providers) {
      try { out = out.concat(p(q) || []); } catch (e) { Store.log('palette provider: ' + e); }
      if (out.length > 60) break;
    }
    this.results = out.slice(0, 40);
    this.at = 0;
    this.paint();
  },

  paint() {
    const list = document.getElementById('palettelist');
    list.innerHTML = this.results.length ? this.results.map((r, i) => `
      <button class="row ${i === this.at ? 'on' : ''}" data-i="${i}">
        <span class="rico">${r.icon || '·'}</span>
        <span class="rmain">${UI.esc(r.title)}</span>
        ${r.hint ? `<span class="rsub">${UI.esc(r.hint)}</span>` : ''}
      </button>`).join('') : '<div class="empty small"><b>Nothing found</b></div>';
    list.querySelector('.row.on')?.scrollIntoView({ block: 'nearest' });
  },

  move(d) {
    if (!this.results.length) return;
    this.at = (this.at + d + this.results.length) % this.results.length;
    this.paint();
  },

  run() {
    const r = this.results[this.at];
    if (!r) return;
    this.close();
    try { r.run(); } catch (e) { Store.log('palette run: ' + e); UI.toast('That did not work'); }
  },
};

function wirePalette() {
  const box = document.getElementById('palette');
  const input = box.querySelector('input');
  input.addEventListener('input', () => UI.palette.draw());
  input.addEventListener('keydown', e => {
    if (e.key === 'ArrowDown') { e.preventDefault(); UI.palette.move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); UI.palette.move(-1); }
    else if (e.key === 'Enter') { e.preventDefault(); UI.palette.run(); }
    else if (e.key === 'Escape') { e.preventDefault(); UI.palette.close(); }
  });
  document.getElementById('palettelist').addEventListener('click', e => {
    const b = e.target.closest('[data-i]');
    if (!b) return;
    UI.palette.at = +b.dataset.i;
    UI.palette.run();
  });
  box.addEventListener('pointerdown', e => { if (e.target === box) UI.palette.close(); });

  // ------------------------------------------------------- built-in providers

  const cut = (list, q, n) => list.slice(0, q ? n : Math.min(n, 5));

  UI.palette.add(q => cut(UI.lib.search(q, 'board'), q, 8).map(b => ({
    title: b.name, icon: '▦', hint: b.folder ? b.folder.split('/').pop() : 'Board',
    run: () => UI.go('board', { path: b.path }),
  })));

  UI.palette.add(q => cut(UI.lib.search(q, 'note'), q, 8).map(n => ({
    title: n.name, icon: '▤', hint: 'Note',
    run: () => UI.go('note', { path: n.path }),
  })));

  UI.palette.add(q => {
    const s = q.toLowerCase();
    return WorkCore.sel.projects(Work.state)
      .filter(p => !s || p.name.toLowerCase().includes(s))
      .slice(0, 6)
      .map(p => {
        const n = WorkCore.sel.progress(Work.state, p.id);
        return { title: p.name, icon: '◈', hint: `Project · ${n.done}/${n.total}`,
                 run: () => UI.go('project', { id: p.id }) };
      });
  });

  UI.palette.add(q => {
    const s = q.toLowerCase();
    if (!s) return [];
    return WorkCore.sel.tasks(Work.state, { open: true })
      .filter(t => t.title.toLowerCase().includes(s))
      .slice(0, 8)
      .map(t => ({
        title: t.title, icon: '☐',
        hint: [t.projectId && Work.state.projects[t.projectId]?.name, t.due && UI.day(t.due)].filter(Boolean).join(' · ') || 'Task',
        run: () => UI.go(t.projectId ? 'project' : 'tasks', t.projectId ? { id: t.projectId } : { task: t.id }),
      }));
  });

  UI.palette.add(q => {
    const s = q.toLowerCase();
    return UI.palette.commands
      .filter(c => !s || c.title.toLowerCase().includes(s))
      .slice(0, s ? 10 : 4)
      .map(c => ({ title: c.title, icon: '⌘', hint: c.hint || 'Command', run: c.run }));
  });
}

// ---------------------------------------------------------------- capture
//
// One field. What you typed decides what it becomes, so there is nothing to fill
// in and nothing to choose before you can write the thing down.

/* `#project` picks a project, `!fri` sets a due date, the rest is the title.
   Kept pure and separate from the overlay so it can be tested on its own. */
function parseCapture(text) {
  const raw = String(text || '');
  const firstLine = raw.split('\n')[0];
  let project = null, due = null, priority = null;

  const rest = firstLine
    .replace(/(^|\s)#([^\s#]+)/g, (m, sp, name) => { project = name; return sp; })
    .replace(/(^|\s)!([^\s!]+)/g, (m, sp, token) => {
      const d = parseDue(token);
      if (d) { due = d; return sp; }
      const p = { p0: 0, p1: 1, p2: 2, p3: 3, low: 0, high: 3 }[token.toLowerCase()];
      if (p !== undefined) { priority = p; return sp; }
      return m;                                   // not a date, so it is just text
    })
    .replace(/\s+/g, ' ')
    .trim();

  const body = raw.split('\n').slice(1).join('\n');
  return { title: rest, project, due, priority, body };
}

const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

function parseDue(token) {
  const t = String(token).toLowerCase();
  const today = UI.today();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) return t;
  if (t === 'today' || t === 'tod') return today;
  if (t === 'tomorrow' || t === 'tom' || t === 'tmr') return UI.addDays(today, 1);
  if (t === 'week' || t === 'nextweek') return UI.addDays(today, 7);
  const days = /^\+(\d+)d?$/.exec(t);
  if (days) return UI.addDays(today, +days[1]);
  const i = DAYS.findIndex(d => t === d || t.startsWith(d) && t.length <= 9);
  if (i >= 0) {
    // The next one of those, counting today: saying "!fri" on a Friday means
    // today, not a week from now.
    const from = new Date(today + 'T00:00:00Z').getUTCDay();
    return UI.addDays(today, (i - from + 7) % 7);
  }
  return null;
}

UI.capture = {
  mode: 'task',          // 'task' | 'note'
  open_: false,

  open(prefill = '') {
    UI.palette.close();
    const box = document.getElementById('capture');
    box.hidden = false;
    this.open_ = true;
    this.mode = 'task';
    const field = box.querySelector('textarea');
    field.value = prefill || '';
    this.paint();
    field.focus();
    field.setSelectionRange(field.value.length, field.value.length);
  },

  close() {
    document.getElementById('capture').hidden = true;
    this.open_ = false;
  },

  toggle() { this.mode = this.mode === 'task' ? 'note' : 'task'; this.paint(); },

  paint() {
    const box = document.getElementById('capture');
    box.dataset.mode = this.mode;
    const field = box.querySelector('textarea');
    field.placeholder = this.mode === 'task'
      ? 'What needs doing?   #project  !today'
      : 'Write it down. The first line is the title.';
    box.querySelector('.capmode').textContent = this.mode === 'task' ? 'Task' : 'Note';
    const p = parseCapture(field.value);
    const bits = [];
    if (p.project) bits.push('#' + p.project);
    if (p.due) bits.push(UI.day(p.due));
    box.querySelector('.capbits').innerHTML = bits.map(b => `<span class="pill">${UI.esc(b)}</span>`).join('');
  },

  /** Returns what it made, so a caller can open it. */
  async save(keepOpen) {
    const box = document.getElementById('capture');
    const field = box.querySelector('textarea');
    const text = field.value.trim();
    if (!text) { if (!keepOpen) this.close(); return null; }
    const p = parseCapture(text);
    if (!p.title) { if (!keepOpen) this.close(); return null; }

    let made = null;
    if (this.mode === 'note') {
      const r = await Store.createNote(null, p.title, text.split('\n').slice(1).join('\n').trim());
      if (p.project) {
        const proj = resolveProject(p.project);
        const refs = (Work.state.projects[proj]?.refs || []).concat([{ kind: 'note', id: '', path: r.path, name: r.name }]);
        Work.put('project', proj, { refs });
      }
      await UI.refresh();
      made = { kind: 'note', ...r };
      UI.toast('Note created', { action: { label: 'Open', run: () => UI.go('note', { path: r.path }) } });
    } else {
      const patch = { title: p.title, status: 'todo', assignee: 'me' };
      if (p.due) patch.due = p.due;
      if (p.priority !== null) patch.priority = p.priority;
      if (p.project) patch.projectId = resolveProject(p.project);
      if (p.body) patch.notes = p.body;
      const id = Work.put('task', null, patch);
      made = { kind: 'task', id };
      UI.toast(p.due ? `Task added for ${UI.day(p.due)}` : 'Task added');
    }

    if (keepOpen) { field.value = ''; this.paint(); field.focus(); }
    else this.close();
    return made;
  },
};

/** A #tag names a project. If no project answers to it, that is a new project —
 *  capture is one step, and stopping to make the project first is two. */
function resolveProject(name) {
  const want = name.toLowerCase().replace(/[-_]/g, ' ');
  const all = WorkCore.sel.projects(Work.state, true);
  const hit = all.find(p => p.name.toLowerCase() === want)
           || all.find(p => p.name.toLowerCase().replace(/[-_]/g, ' ') === want)
           || all.find(p => p.name.toLowerCase().startsWith(want));
  if (hit) return hit.id;
  return Work.put('project', null, { name, status: 'active' });
}

function wireCapture() {
  const box = document.getElementById('capture');
  const field = box.querySelector('textarea');
  field.addEventListener('input', () => UI.capture.paint());
  field.addEventListener('keydown', e => {
    if (e.key === 'Tab') { e.preventDefault(); UI.capture.toggle(); return; }
    if (e.key === 'Escape') { e.preventDefault(); UI.capture.close(); return; }
    if (e.key === 'Enter' && e.altKey) return;              // a real newline
    if (e.key === 'Enter') { e.preventDefault(); UI.capture.save(e.shiftKey); }
  });
  box.addEventListener('pointerdown', e => { if (e.target === box) UI.capture.close(); });
  box.querySelector('.capmode').onclick = () => { UI.capture.toggle(); field.focus(); };
}

// ---------------------------------------------------------------- boards screen
//
// The one library. Everything at once, with search, and the management that used
// to live in an overlay you had to know about.

UI.register('boards', {
  title: 'Boards',
  q: '',
  folder: null,

  mount(el) {
    this.el = el;
    el.innerHTML = `
      <header class="shead">
        <h1>Boards</h1>
        <div class="actions">
          <input class="inp search" id="boardSearch" placeholder="Search boards…" autocomplete="off" spellcheck="false" value="${UI.esc(this.q)}">
          <button class="b" data-act="folder">New folder</button>
          <button class="b primary" data-act="new">New board</button>
        </div>
      </header>
      <div id="boardsBody"></div>`;
    el.querySelector('#boardSearch').addEventListener('input', e => { this.q = e.target.value; this.draw(); });
    el.querySelector('[data-act="new"]').onclick = () => MENU.newBoard();
    el.querySelector('[data-act="folder"]').onclick = () => MENU.newFolder();
    this.draw();
    if (!UI.lib.at) UI.refresh();
  },

  onLibrary() { if (this.el && document.body.contains(this.el)) this.draw(); },

  draw() {
    const body = this.el?.querySelector('#boardsBody');
    if (!body) return;
    let boards = UI.lib.search(this.q, 'board');
    if (this.folder) boards = boards.filter(b => b.folder === this.folder);
    const folders = UI.lib.folders;

    body.innerHTML = `
      ${folders.length ? `<div class="chips">
        <button class="chip ${!this.folder ? 'on' : ''}" data-folder="">All</button>
        ${folders.map(f => `<button class="chip ${this.folder === f.path ? 'on' : ''}" data-folder="${UI.esc(f.path)}">${UI.esc(f.name)}</button>`).join('')}
      </div>` : ''}
      ${boards.length ? `<div class="grid">${boards.map(b => `
        <div class="tile ${b.path === Store.path ? 'on' : ''}" data-open="${UI.esc(b.path)}">
          <div class="thumb"></div>
          <div class="tmeta">
            <b>${UI.esc(b.name)}</b>
            <i>${b.folder ? UI.esc(b.folder.split('/').pop()) + ' · ' : ''}${b.cards} card${b.cards === 1 ? '' : 's'} · ${UI.ago(b.modified)}</i>
          </div>
          <button class="b ico more" data-more="${UI.esc(b.path)}" title="More">⋯</button>
        </div>`).join('')}</div>`
      : `<div class="empty"><b>${this.q ? 'No boards match that' : 'No boards yet'}</b>
           <p>${this.q ? 'Try fewer words.' : 'A board is an infinite canvas of cards and arrows.'}</p>
           ${this.q ? '' : '<button class="b primary" data-act="new2">New board</button>'}</div>`}`;

    body.querySelectorAll('[data-folder]').forEach(b => b.onclick = () => {
      this.folder = b.dataset.folder || null; this.draw();
    });
    body.querySelectorAll('[data-open]').forEach(t => t.onclick = e => {
      if (e.target.closest('[data-more]')) return;
      UI.go('board', { path: t.dataset.open });
    });
    body.querySelectorAll('[data-more]').forEach(b => b.onclick = e => {
      e.stopPropagation();
      this.rowMenu(b, b.dataset.more);
    });
    body.querySelector('[data-act="new2"]')?.addEventListener('click', () => MENU.newBoard());
  },

  rowMenu(anchor, path) {
    const entry = UI.lib.find(path);
    const items = [
      { label: 'Open', run: () => UI.go('board', { path }) },
      { label: 'Rename…', run: async () => {
        const name = await UI.prompt('Rename board', entry?.name || '');
        if (!name) return;
        const r = await Store.renameBoard(path, name);
        if (path === Store.path) { Store.path = r.path; Store.name = r.name; Store.setTitle(r.name); }
        await UI.refresh();
      } },
      { label: 'Duplicate', run: async () => { await Store.duplicateBoard(path); await UI.refresh(); UI.toast('Duplicated'); } },
      { label: 'Show in Finder', run: () => Store.revealInFinder(path) },
    ];
    if (UI.lib.folders.length) {
      items.push({ sep: true });
      for (const f of [{ path: '', name: 'Library root' }].concat(UI.lib.folders)) {
        if ((entry?.folder || '') === f.path) continue;
        items.push({ label: 'Move to ' + f.name, run: async () => {
          const r = await Store.moveBoard(path, f.path || null);
          if (path === Store.path && r?.path) Store.path = r.path;
          await UI.refresh(); UI.toast('Moved to ' + f.name);
        } });
      }
    }
    items.push({ sep: true });
    items.push({ label: 'Move to trash', danger: true, run: async () => {
      const ok = await UI.confirm('Move this board to the Atlas trash? It stays recoverable in .atlas/trash.',
                                  { ok: 'Move to trash', danger: true });
      if (!ok) return;
      await Store.trashBoard(path);
      if (path === Store.path) { Store.path = null; Atlas.board = null; }
      await UI.refresh();
      UI.toast('Moved to trash');
    } });
    UI.menu(anchor, items);
  },
});

// ---------------------------------------------------------------- keyboard

function closeAllOverlays() {
  closePop();
  if (UI.palette.open_) UI.palette.close();
  if (UI.capture.open_) UI.capture.close();
}

const typing = e => {
  const t = e.target;
  return t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT'
            || t.hasAttribute?.('contenteditable'));
};

function wireKeys() {
  addEventListener('keydown', e => {
    const meta = e.metaKey || e.ctrlKey;

    // Escape closes whatever is on top, innermost first.
    if (e.key === 'Escape') {
      if (popClose) { e.preventDefault(); closePop(); return; }
      if (modalClose) { e.preventDefault(); modalClose(null); return; }
      if (UI.palette.open_) { e.preventDefault(); UI.palette.close(); return; }
      if (UI.capture.open_) { e.preventDefault(); UI.capture.close(); return; }
    }

    /* In the built app the menu bar takes these before the page sees them and
       they arrive through Atlas.menu instead. They are handled here as well so
       the app is the same app in a browser, which is where it gets tested. */
    if (meta && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'k') { e.preventDefault(); UI.palette.open(); return; }
      if (!e.shiftKey && '12345'.includes(e.key)) {
        e.preventDefault(); UI.go(RAIL[+e.key - 1].route); return;
      }
      if (k === 'n') { e.preventDefault(); e.shiftKey ? MENU.newBoard() : MENU.newNote(); return; }
      if (k === 't' && !e.shiftKey) { e.preventDefault(); MENU.newTask(); return; }
    }
    if (e.code === 'Space' && e.ctrlKey && e.altKey) { e.preventDefault(); UI.capture.open(); return; }

    if (UI.palette.open_ || UI.capture.open_ || modalClose) return;

    // The canvas has its own keyboard and owns it while a board is the route.
    if (UI.route.name === 'board') return;
    if (typing(e)) return;

    if (UI._mounted?.keys && UI._mounted.keys(e)) { e.preventDefault(); return; }
  });
}

// ---------------------------------------------------------------- boot

UI.init = function () {
  UI.el = document.getElementById('screen');
  wireRail();
  wirePalette();
  wireCapture();
  wireKeys();
  drawRail();
  Work.on(() => UI.onWork());

  /* The shell's ⌃⌥Space lands here, whatever the app was showing. */
  window.Shell = window.Shell || {};
  window.Shell.capture = () => UI.capture.open();

  UI.palette.command('Quick capture', () => UI.capture.open(), '⌃⌥Space');
  UI.palette.command('New note', () => MENU.newNote(), '⌘N');
  UI.palette.command('New board', () => MENU.newBoard(), '⇧⌘N');
  UI.palette.command('New task', () => MENU.newTask(), '⌘T');
  UI.palette.command('New folder', () => MENU.newFolder(), '⌥⌘N');
  for (const r of RAIL) UI.palette.command('Go to ' + r.label, () => UI.go(r.route), '⌘' + r.key);
  UI.palette.command('Show library in Finder', () => Store.revealInFinder(null));
};

window.UI = UI;
window.parseCapture = parseCapture;
UI.parseCapture = parseCapture;      // §3.3 names it on UI; it is the same function

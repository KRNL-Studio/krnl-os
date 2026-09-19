/* Atlas — sharing, app side.  (docs/WORKSPACE.md §5, §5.1, §6)
 *
 * One button on a board, a note and a project. It publishes, copies the link,
 * and after that keeps the published copy honest: a board or a note republishes
 * five seconds after it changes, and only when the payload really differs.
 *
 * What a board publishes is the app's own drawing. `cardHTML()` builds the
 * cards and `renderArrows()` routes the wires — the same functions the canvas
 * uses, called with the selection cleared — so there is no second layout engine
 * to drift out of step. Sizes come from the measured `_w`/`_h`, never guessed.
 *
 * Comments arrive as workspace messages rather than as a panel of their own, so
 * a question on a share shows up in Home's "Needs you" and in the Inbox next to
 * everything else, and a reply typed there goes back out to the viewer.
 *
 * The workspace key is read once, sent in a header, and never logged, shown or
 * put in a message.
 */

(function () {
  'use strict';

  // ---------------------------------------------------------------- config

  const MEDIA_NAME_RE = /^[a-f0-9]{16,64}\.(png|jpg|jpeg|gif|webp)$/;
  const REPUBLISH_MS = 5000;
  const POLL_MS = 30000;

  let CFG = null;            // { endpoint, ownerKey, viewer } — cached at load
  let ready = null;          // the boot promise

  function parseConfig(raw) {
    if (!raw) return null;
    let o = raw;
    if (typeof o === 'string') { try { o = JSON.parse(o); } catch { return null; } }
    if (!o || typeof o !== 'object') return null;
    if (!o.endpoint || !o.ownerKey) return null;
    return { endpoint: String(o.endpoint).replace(/\/+$/, ''), ownerKey: String(o.ownerKey), viewer: o.viewer || '' };
  }

  // ---------------------------------------------------------------- the wire

  class ShareErr extends Error {
    constructor(status, code, message) { super(message); this.status = status; this.code = code; }
  }

  async function api(action, body) {
    if (!CFG) throw new ShareErr(0, 'no_config', 'Sharing is not set up on this Mac');
    let res;
    try {
      res = await fetch(CFG.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-atlas-owner': CFG.ownerKey },
        body: JSON.stringify(Object.assign({ action }, body || {})),
      });
    } catch {
      throw new ShareErr(0, 'offline', 'No connection');
    }
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      throw new ShareErr(res.status, (data && data.error && data.error.code) || 'server_error',
        (data && data.error && data.error.message) || ('HTTP ' + res.status));
    }
    return data;
  }

  /** Every failure is a calm sentence in a toast. Nothing throws into a screen. */
  function say(e, what) {
    const st = e && e.status, code = e && e.code, msg = String((e && e.message) || e || '');
    if (code === 'no_config' || st === 401 || st === 403) return UI.toast('Sharing is not set up on this Mac');
    if (st === 0) return UI.toast('No connection — ' + (what || 'that') + ' will have to wait');
    if (st === 409) return UI.toast('That item is already shared under another link');
    if (st === 413) {
      if (/file/i.test(msg)) return UI.toast('That image is over 8 MB, so it was left out');
      return UI.toast('This board is too big to share — the limit is 4 MB');
    }
    if (st === 415) return UI.toast('That image format cannot be shared');
    if (st === 429) return UI.toast(msg);
    if (st === 404) return UI.toast('That share is no longer on the server');
    if (st === 400 && /no project with that id/i.test(msg)) return UI.toast('Syncing… try again in a moment');
    return UI.toast(msg || 'That did not work');
  }

  // ---------------------------------------------------------------- registry
  //
  // .atlas/shares.json: [{ token, kind, ref, title, url, created, lastPublished,
  //                        hash, boardId?, comments?, lastComment?, sent?, resolved? }]

  let reg = [];
  let regLoaded = false;
  let saveTimer = 0;

  async function loadRegistry() {
    if (regLoaded) return reg;
    try {
      const raw = await Store.readShares();
      const arr = typeof raw === 'string' ? JSON.parse(raw || '[]') : (raw || []);
      reg = Array.isArray(arr) ? arr.filter(e => e && e.token && e.kind && e.ref) : [];
    } catch { reg = []; }
    regLoaded = true;
    return reg;
  }

  function saveRegistry() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      Store.writeShares(JSON.stringify(reg, null, 2)).catch(() => {});
    }, 120);
  }

  const find = (kind, ref) => reg.find(e => e.kind === kind && e.ref === ref) || null;
  const byToken = t => reg.find(e => e.token === t) || null;

  // ---------------------------------------------------------------- hashing
  //
  // Only ever compared with itself, so a 64-bit FNV over the serialised payload
  // is plenty and costs nothing next to building the payload in the first place.

  function hashOf(value) {
    const s = JSON.stringify(value);
    let h1 = 0x811c9dc5, h2 = 0x01000193;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      h1 = (h1 ^ c) >>> 0; h1 = Math.imul(h1, 16777619) >>> 0;
      h2 = (h2 + c) >>> 0; h2 = Math.imul(h2, 2246822519) >>> 0;
    }
    return h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }

  // ---------------------------------------------------------------- payloads

  const BANNED = 'script,iframe,object,embed,link,meta,base,form,applet,frame,frameset,noscript,template';

  const safeLink = u => /^(https?:|mailto:)/i.test(String(u || '').trim());

  /** Every component in a card, nested toggles and child cards included. */
  function walkComponents(card, fn) {
    const comps = k => {
      fn(k);
      for (const child of k.children || []) comps(child);
    };
    for (const k of card.components || []) comps(k);
    for (const kid of card.children || []) walkComponents(kid, fn);
  }

  /** Numbers out of the wires SVG, so the bounds include a detouring route. */
  function svgExtent(svgHtml) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const re = /(?:\sd="([^"]*)"|\spoints="([^"]*)"|\sx="([-\d.]+)"\sy="([-\d.]+)")/g;
    let m;
    while ((m = re.exec(svgHtml))) {
      const body = m[1] || m[2] || (m[3] !== undefined ? m[3] + ' ' + m[4] : '');
      const nums = String(body).match(/-?\d+(?:\.\d+)?/g);
      if (!nums) continue;
      for (let i = 0; i + 1 < nums.length; i += 2) {
        const x = +nums[i], y = +nums[i + 1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
        if (x < x0) x0 = x; if (x > x1) x1 = x;
        if (y < y0) y0 = y; if (y > y1) y1 = y;
      }
    }
    return x0 === Infinity ? null : { x0, y0, x1, y1 };
  }

  /** Every custom property the theme (and render()) put on :root. */
  function rootCss() {
    const st = document.documentElement.style;
    const out = [];
    for (let i = 0; i < st.length; i++) {
      const name = st[i];
      if (name.startsWith('--')) out.push('  ' + name + ':' + st.getPropertyValue(name).trim() + ';');
    }
    return ':root{\n' + out.join('\n') + '\n}';
  }

  /**
   * §5.1 board payload, built from the board that is open.
   *
   * Every card is rendered, not only the mounted ones: virtualisation is a
   * property of this screen, not of the board, and a share that quietly dropped
   * whatever was off camera would be a different document.
   */
  function boardPayload() {
    if (!window.Atlas || !Atlas.board) throw new ShareErr(0, 'no_board', 'Open a board first');
    const board = Atlas.board;
    const cards = board.cards || [];
    if (!cards.length) throw new ShareErr(0, 'empty', 'There is nothing on this board yet');

    measureAll();                                    // every card has _w/_h

    // The selection is this screen's state, not the board's: a share must not
    // carry a highlight, resize handles or connector dots.
    const sel = Atlas.sel;
    let html, wires;
    Atlas.sel = { cardId: null, cmpId: null, arrowId: null };
    try {
      html = cards.map(c => cardHTML(c)).join('\n');
      renderArrows();                                // routed with nothing live
      wires = (document.getElementById('wires') || {}).innerHTML || '';
    } finally {
      Atlas.sel = sel;
      try { renderArrows(); } catch { /* the canvas redraws itself anyway */ }
    }

    // ---- bounds, in board pixels, with a small margin
    const M = 40;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const c of cards) {
      const w = c._w || 0, h = c._h || 0;
      if (c.x < x0) x0 = c.x; if (c.y < y0) y0 = c.y;
      if (c.x + w > x1) x1 = c.x + w; if (c.y + h > y1) y1 = c.y + h;
    }
    const ext = svgExtent(wires);
    if (ext) {
      x0 = Math.min(x0, ext.x0); y0 = Math.min(y0, ext.y0);
      x1 = Math.max(x1, ext.x1); y1 = Math.max(y1, ext.y1);
    }
    const ox = x0 - M, oy = y0 - M;
    const width = Math.max(1, Math.round(x1 - x0 + M * 2));
    const height = Math.max(1, Math.round(y1 - y0 + M * 2));

    // ---- the editing chrome comes off, in a detached container
    const box = document.createElement('div');
    box.innerHTML = html;

    for (const n of box.querySelectorAll('.adder,.rz,.dot,.grip,.draghandle,[data-pickimage]')) n.remove();
    for (const n of box.querySelectorAll(BANNED)) n.remove();
    for (const n of box.querySelectorAll('[contenteditable]')) n.removeAttribute('contenteditable');
    for (const n of box.querySelectorAll('*')) {
      for (const a of Array.from(n.attributes)) if (/^on/i.test(a.name)) n.removeAttribute(a.name);
    }

    // Top-level cards move to the normalised origin. Nested cards are laid out
    // by flow inside their parent and carry no left/top at all.
    for (const c of cards) {
      const el = box.querySelector(`.card[data-c="${CSS.escape(c.id)}"]`);
      if (!el) continue;
      el.style.left = (c.x - ox) + 'px';
      el.style.top = (c.y - oy) + 'px';
    }

    // ---- images: `data-media`, no src (§5.1)
    const mediaOf = new Map();
    for (const c of cards) walkComponents(c, k => { if (k.kind === 'image' && k.media) mediaOf.set(k.id, k.media); });
    const media = [];
    for (const el of box.querySelectorAll('.cmp.image')) {
      const name = mediaOf.get(el.getAttribute('data-k'));
      let img = el.querySelector('img');
      if (name && MEDIA_NAME_RE.test(name)) {
        /* The card knows which file it holds even when this screen could not
           draw it — the private media scheme needs a library root, and the
           browser fallback has none. The share is built from the model, so it
           carries the picture either way. */
        if (!img) { img = document.createElement('img'); el.insertBefore(img, el.firstChild); }
        img.removeAttribute('src');
        img.setAttribute('data-media', name);
        img.setAttribute('alt', '');
        if (!media.includes(name)) media.push(name);
      } else if (img && !/^data:image\//i.test(img.getAttribute('src') || '')) {
        img.remove();                                 // nothing the viewer could resolve
      }
    }

    // ---- widgets never travel; the file stays on this Mac
    for (const el of box.querySelectorAll('.cmp.widget')) {
      el.innerHTML = '<div class="ph widgetph">HTML widget</div>';
    }

    // ---- links: only what the viewer will agree to open
    for (const el of box.querySelectorAll('[data-openurl]')) {
      if (!safeLink(el.getAttribute('data-openurl'))) el.removeAttribute('data-openurl');
    }
    for (const a of box.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href');
      a.removeAttribute('href');
      if (safeLink(href)) a.setAttribute('data-openurl', href.trim());
    }

    const shifted = `<svg id="wires"><g transform="translate(${-ox},${-oy})">${wires}</g></svg>`;

    const ds = document.documentElement.dataset;
    return {
      html: box.innerHTML + '\n' + shifted,
      css: rootCss(),
      attrs: { surface: ds.surface || '', shadow: ds.shadow || '', arrows: ds.arrows || '', theme: ds.theme || '' },
      width, height,
      cards: cards.map(c => ({
        id: c.id,
        x: Math.round(c.x - ox), y: Math.round(c.y - oy),
        w: Math.round(c._w || 0), h: Math.round(c._h || 0),
      })),
      media,
    };
  }

  async function notePayload(path) {
    const n = await Store.readNote(path);
    const markdown = (n && n.text) || '';
    const media = [];
    const re = /!\[[^\]]*\]\(\s*(?:\.\/)?media\/([^)\s]+)\s*\)/g;
    let m;
    while ((m = re.exec(markdown))) {
      let name;
      try { name = decodeURIComponent(m[1]); } catch { name = m[1]; }
      if (MEDIA_NAME_RE.test(name) && !media.includes(name)) media.push(name);
    }
    return { markdown, media };
  }

  async function buildPayload(kind, ref) {
    if (kind === 'board') return boardPayload();
    if (kind === 'note') return notePayload(ref);
    return { projectId: ref };
  }

  // ---------------------------------------------------------------- publish

  /** The package the media of a share lives in. */
  const packageOf = (kind, ref) => (kind === 'note' ? ref : (kind === 'board' ? ref : null));

  async function uploadMedia(token, kind, ref, names) {
    const pkg = packageOf(kind, ref);
    if (!pkg || !names || !names.length) return;
    for (const name of names) {
      let file = null;
      try { file = await Store.readMedia(pkg, name); } catch { file = null; }
      if (!file || !file.data) continue;              // the viewer shows a gap, not an error
      try {
        await api('media', { token, name, mime: file.mime, data: file.data });
      } catch (e) {
        say(e, 'that image');
        if (e.status === 401 || e.status === 403 || e.status === 0) return;
      }
    }
  }

  /** A project link is a live view of the workspace, so the project has to be
   *  on the server before the link can point at it. */
  async function pushWorkspace() {
    const S = window.Sync;
    if (!S || !S.status || !S.status.on) return;
    const go = S.flush || S.cycle || S.sync || S.push;
    if (typeof go !== 'function') return;
    try { await go.call(S); } catch { /* publish will say "syncing…" */ }
  }

  /**
   * Publish, or republish. Returns the registry entry, or null when nothing
   * needed doing (`quiet` skips the toasts for the automatic passes).
   */
  async function publish(kind, ref, title, opts) {
    opts = opts || {};
    await loadRegistry();
    const prev = find(kind, ref);

    if (kind === 'project') await pushWorkspace();

    const payload = await buildPayload(kind, ref);
    const hash = hashOf(payload);
    if (prev && prev.hash === hash && !opts.force) return prev;

    const r = await api('publish', {
      token: prev ? prev.token : undefined,
      kind, ref,
      title: String(title || 'Untitled').slice(0, 200),
      payload,
    });

    const url = String(r.url || '').replace(/([^:])\/\/\?s=/, '$1/?s=');
    const entry = prev || { token: r.token, kind, ref, created: Date.now(), comments: 0, sent: [], resolved: [] };
    entry.token = r.token;
    entry.kind = kind;
    entry.ref = ref;
    entry.title = r.title || title;
    entry.url = CFG && CFG.viewer ? String(CFG.viewer).replace(/\/+$/, '') + '/?s=' + r.token : url;
    entry.lastPublished = Date.now();
    entry.hash = hash;
    if (kind === 'board' && Atlas.board && Atlas.board.id) entry.boardId = Atlas.board.id;
    if (!prev) reg.push(entry);
    saveRegistry();

    if (r.missingMedia && r.missingMedia.length) await uploadMedia(entry.token, kind, ref, r.missingMedia);

    startPolling();
    paintAll();
    return entry;
  }

  async function unpublish(entry) {
    await api('unpublish', { token: entry.token });
    reg = reg.filter(e => e !== entry);
    saveRegistry();
    paintAll();
  }

  // ---------------------------------------------------------------- the button

  /* The clipboard can refuse — the browser fallback goes through
     navigator.clipboard, which rejects when the document is not focused — and a
     rejected promise nobody is holding is an error in the console for what is,
     at worst, a link that has to be copied again. */
  function copy(entry) {
    Promise.resolve(Store.clipboard(entry.url)).catch(() => {});
    UI.toast('Link copied');
  }

  function openMenu(anchor, entry, ctx) {
    const items = [
      { label: 'Copy link', run: () => copy(entry) },
      { label: 'Open in browser', run: () => Store.openURL(entry.url).catch(() => {}) },
    ];
    if (entry.kind !== 'project') {
      items.push({
        label: 'Republish now',
        hint: entry.lastPublished ? UI.ago(entry.lastPublished) : '',
        run: async () => {
          try {
            await publish(entry.kind, entry.ref, ctx.title || entry.title, { force: true });
            UI.toast('Republished');
          } catch (e) { say(e, 'republishing'); }
        },
      });
    }
    items.push({ sep: true });
    items.push({
      label: 'Comments',
      hint: String(entry.comments || 0),
      run: () => UI.go('shared'),
    });
    items.push({ sep: true });
    items.push({
      label: 'Stop sharing',
      danger: true,
      run: async () => {
        if (!(await UI.confirm('Stop sharing “' + (entry.title || 'this') + '”? The link stops working for everyone.',
          { ok: 'Stop sharing', danger: true }))) return;
        try { await unpublish(entry); UI.toast('Link stopped'); }
        catch (e) { say(e, 'stopping the link'); }
      },
    });
    UI.menu(anchor, items);
  }

  function paintButton(btn) {
    const ctx = btn._share;
    const entry = find(ctx.kind, ctx.ref);
    btn.classList.toggle('on', !!entry);
    btn.textContent = entry ? 'Shared' : 'Share';
    btn.title = entry ? 'Shared — click for the link and more' : 'Publish a read-only link';
    btn.disabled = false;
  }

  const buttons = new Set();

  function paintAll() {
    for (const b of Array.from(buttons)) {
      if (!b.isConnected) { buttons.delete(b); continue; }
      paintButton(b);
    }
    const s = UI.screens && UI.screens.shared;
    if (s && s._draw) s._draw();                    // it checks that it is still mounted
  }

  /**
   * `Share.button(el, opts)` renders into `el`; `Share.button(opts)` returns the
   * element instead. Both shapes are already called from other screens.
   */
  function button(a, b) {
    const el = a && a.nodeType === 1 ? a : null;
    const opts = el ? (b || {}) : (a || {});
    if (!CFG || !opts.kind || !opts.ref) return null;

    const btn = UI.h('<button class="b sm sharebtn">Share</button>');
    btn._share = { kind: opts.kind, ref: opts.ref, title: opts.title || '' };
    buttons.add(btn);
    paintButton(btn);

    btn.onclick = async () => {
      const ctx = btn._share;
      const entry = find(ctx.kind, ctx.ref);
      if (entry) return openMenu(btn, entry, ctx);
      btn.disabled = true;
      btn.textContent = 'Sharing…';
      try {
        const made = await publish(ctx.kind, ctx.ref, ctx.title, { force: true });
        copy(made);
      } catch (e) {
        say(e, 'sharing');
      } finally {
        paintButton(btn);
      }
    };

    if (el) { el.innerHTML = ''; el.appendChild(btn); }
    return btn;
  }

  // ------------------------------------------------- the board's own button
  //
  // The canvas chrome belongs to app.js, so the button is injected next to the
  // status bar's own rather than written into index.html.

  function syncBoardButton() {
    const bar = document.getElementById('status');
    if (!bar) return;
    const existing = bar.querySelector('.sharebtn');
    const onBoard = UI.route && UI.route.name === 'board' && window.Atlas && Atlas.board;
    if (!onBoard || !CFG) { if (existing) { buttons.delete(existing); existing.remove(); } return; }

    const ref = Store.path || (UI.route.params && UI.route.params.path);
    if (!ref) return;
    const title = Atlas.board.name || Store.name || 'Board';

    if (existing) {
      existing._share = { kind: 'board', ref, title };
      paintButton(existing);
      return;
    }
    const btn = button({ kind: 'board', ref, title });
    if (!btn) return;
    const sep = bar.querySelector('.statsep');
    bar.insertBefore(btn, sep || bar.lastElementChild);
  }

  // ---------------------------------------------------------------- auto-republish

  const timers = new Map();

  function scheduleRepublish(kind, ref, title) {
    const entry = find(kind, ref);
    if (!entry) return;
    const key = kind + ':' + ref;
    clearTimeout(timers.get(key));
    timers.set(key, setTimeout(async () => {
      timers.delete(key);
      if (!find(kind, ref)) return;
      try { await publish(kind, ref, title || entry.title); }
      catch (e) { say(e, 'republishing'); }
    }, REPUBLISH_MS));
  }

  // ---------------------------------------------------------------- inbox
  //
  // A comment becomes an ordinary workspace message, with a deterministic id, so
  // re-polling the same comment is a no-op and Home's "Needs you" and the Inbox
  // pick it up with no code of their own.

  let pollTimer = 0;

  const liveShares = () => reg.filter(e => e.kind === 'board' || e.kind === 'note');

  function startPolling() {
    if (pollTimer || !CFG) return;
    if (!liveShares().length) return;
    pollTimer = setInterval(() => { poll().catch(() => {}); }, POLL_MS);
    poll().catch(() => {});
  }

  function stopPolling() {
    clearInterval(pollTimer);
    pollTimer = 0;
  }

  let polling = false;

  async function poll() {
    if (polling || !CFG) return;
    await loadRegistry();
    const live = liveShares();
    if (!live.length) { stopPolling(); return; }
    polling = true;
    try {
      let since = '';
      for (const e of live) if (e.lastComment && (!since || e.lastComment > since)) since = e.lastComment;
      const r = await api('inbox', since ? { since } : {});
      let changed = false;
      for (const c of (r && r.comments) || []) {
        const entry = byToken(c.token);
        if (!entry) continue;
        if (!entry.lastComment || c.createdAt > entry.lastComment) { entry.lastComment = c.createdAt; changed = true; }
        if (c.isOwner) continue;
        const id = 'c_' + c.id;
        if (Work.state.messages[id]) continue;
        entry.comments = (entry.comments || 0) + 1;
        changed = true;
        Work.put('msg', id, {
          channel: 'general',
          by: '@' + c.author,
          text: c.body,
          kind: 'question',
          needsReply: true,
          ref: { kind: entry.kind, path: entry.ref, name: entry.title },
          commentId: c.id,
          token: entry.token,
          created: Date.parse(c.createdAt) || Date.now(),
        }, '@' + c.author);
      }
      if (changed) { saveRegistry(); paintAll(); }
    } catch (e) {
      if (e.status === 401 || e.status === 403) stopPolling();
    } finally {
      polling = false;
    }
  }

  // ------------------------------------------------- back out to the viewer
  //
  // Rohit answers a comment like any other message. What makes it a reply on the
  // share is that it hangs off a message this file created; `sent` is what stops
  // it going out twice.

  let outbound = false;

  async function flushOutbound() {
    if (outbound || !CFG || !regLoaded) return;
    outbound = true;
    try {
      const msgs = Object.values(Work.state.messages || {});
      for (const m of msgs) {
        if (!m.replyTo || m.by !== 'me' || !m.text) continue;
        const parent = Work.state.messages[m.replyTo];
        if (!parent || !parent.commentId || !parent.token) continue;
        const entry = byToken(parent.token);
        if (!entry) continue;
        entry.sent = entry.sent || [];
        if (entry.sent.includes(m.id)) continue;
        entry.sent.push(m.id);                        // claimed before the call, so a
        saveRegistry();                                // retry cannot post it twice
        try {
          await api('reply', { token: entry.token, body: String(m.text), parentId: parent.commentId });
        } catch (e) {
          entry.sent = entry.sent.filter(x => x !== m.id);
          saveRegistry();
          if (e.status !== 0) say(e, 'sending that reply');
          break;
        }
      }
      for (const m of msgs) {
        if (!m.commentId || !m.token || !m.resolved) continue;
        const entry = byToken(m.token);
        if (!entry) continue;
        entry.resolved = entry.resolved || [];
        if (entry.resolved.includes(m.commentId)) continue;
        entry.resolved.push(m.commentId);
        saveRegistry();
        try {
          await api('resolve', { commentId: m.commentId, resolved: true });
        } catch (e) {
          entry.resolved = entry.resolved.filter(x => x !== m.commentId);
          saveRegistry();
          break;
        }
      }
    } finally {
      outbound = false;
    }
  }

  // ---------------------------------------------------------------- the screen

  UI.register('shared', {
    title: 'Shared links',

    mount(el) {
      this.el = el;
      this._draw = () => {
        if (!this.el || !document.body.contains(this.el)) return;
        this.draw();
      };
      loadRegistry().then(() => this._draw());
      this.draw();
    },

    unmount() { this.el = null; },

    draw() {
      const el = this.el;
      if (!el) return;
      if (!CFG) {
        el.innerHTML = `<header class="shead"><h1>Shared links</h1></header>
          <div class="empty"><b>Sharing is not set up on this Mac</b>
          <p>There is no endpoint and key in <code>.atlas/share.json</code>.</p></div>`;
        return;
      }
      if (!reg.length) {
        el.innerHTML = `<header class="shead"><h1>Shared links</h1></header>
          <div class="empty"><b>Nothing is shared</b>
          <p>Open a board, a note or a project and press Share.</p></div>`;
        return;
      }
      const ICON = { board: '▦', note: '✎', project: '◆' };
      el.innerHTML = `
        <header class="shead"><h1>Shared links</h1>
          <span class="sub">${reg.length} link${reg.length === 1 ? '' : 's'}</span></header>
        <section class="sect">
          <div class="rows">${reg.map((e, i) => `
            <div class="row two-line" data-i="${i}">
              <span class="rico">${ICON[e.kind] || '◆'}</span>
              <span class="rbody">
                <span class="rmain">${UI.esc(e.title || e.ref)}</span>
                <span class="rsub sharelink">${UI.esc(e.url || '')}</span>
              </span>
              <span class="rend">
                ${e.comments ? `<span class="pill accent">${e.comments} comment${e.comments === 1 ? '' : 's'}</span>` : ''}
                <span class="rsub">${e.lastPublished ? UI.ago(e.lastPublished) : 'not yet'}</span>
                <span class="racts"><button class="b ico sm" data-more="${i}" title="Actions">⋯</button></span>
              </span>
            </div>`).join('')}</div>
        </section>`;

      el.onclick = ev => {
        const more = ev.target.closest('[data-more]');
        if (more) {
          const entry = reg[+more.dataset.more];
          if (entry) openMenu(more, entry, { title: entry.title });
          return;
        }
        const row = ev.target.closest('[data-i]');
        if (!row) return;
        const entry = reg[+row.dataset.i];
        if (entry) copy(entry);
      };
    },
  });

  UI.palette.command('Shared links', () => UI.go('shared'), 'What is published');

  // ---------------------------------------------------------------- wiring

  function boardRef() {
    return UI.route && UI.route.name === 'board' ? (Store.path || UI.route.params.path) : null;
  }

  async function boot() {
    CFG = parseConfig(await Store.shareConfig().catch(() => null));
    if (!CFG) return;
    await loadRegistry();

    // The board's button, and a republish when the board that is open changes.
    if (typeof UI.onRoute === 'function') UI.onRoute(() => { syncBoardButton(); onRouteChanged(); });
    syncBoardButton();
    onRouteChanged();

    if (window.Atlas && typeof Atlas.on === 'function') {
      Atlas.on(() => {
        syncBoardButton();
        const ref = boardRef();
        if (ref && find('board', ref)) scheduleRepublish('board', ref, Atlas.board && Atlas.board.name);
      });
    }

    if (typeof UI.onLibrary === 'function') UI.onLibrary(reconcileLibrary);

    if (typeof Work.on === 'function') Work.on(() => { flushOutbound().catch(() => {}); });

    window.addEventListener('focus', () => { poll().catch(() => {}); });
    startPolling();
    flushOutbound().catch(() => {});
    paintAll();
  }

  /** Opening a shared note republishes it if its text has moved on. */
  async function onRouteChanged() {
    const r = UI.route;
    if (!r || r.name !== 'note' || !r.params || !r.params.path) return;
    const entry = find('note', r.params.path);
    if (!entry) return;
    try { await publish('note', entry.ref, entry.title); } catch { /* quiet */ }
  }

  /** A rename or a move changes `ref`. The server copes with a changed ref on a
   *  known token; this keeps the registry from pointing at a path that is gone. */
  async function reconcileLibrary() {
    if (!CFG || !reg.length) return;
    let changed = false;
    for (const e of reg) {
      if (e.kind === 'project') continue;
      if (UI.lib.find(e.ref)) continue;
      let hit = null;
      if (e.kind === 'board' && e.boardId) {
        const row = UI.lib.index.find(i => i.kind === 'board' && i.id === e.boardId);
        if (row) hit = row.path;
      }
      if (!hit) continue;
      e.ref = hit;
      const entryName = UI.lib.find(hit);
      if (entryName) e.title = entryName.name;
      changed = true;
      try { await publish(e.kind, e.ref, e.title, { force: true }); } catch { /* next time */ }
    }
    if (changed) { saveRegistry(); paintAll(); }
  }

  // ---------------------------------------------------------------- public

  window.Share = {
    available() { return !!CFG; },
    button,
    /** notes.js may call this after a save; the republish is debounced. */
    noteSaved(path) {
      if (!CFG || !path) return;
      const entry = find('note', path);
      if (entry) scheduleRepublish('note', path, entry.title);
    },
    /** For the Shared screen and anything else that wants to look. */
    list() { return reg.slice(); },
    publish,
    poll,
  };

  ready = boot().catch(e => { try { Store.log('share boot: ' + e); } catch {} });
  window.Share.ready = ready;
})();

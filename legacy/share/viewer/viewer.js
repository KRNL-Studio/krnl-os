/* Atlas — the share viewer.
 *
 * One static page, no framework, no build step. It does two jobs:
 *
 *   ?s=<token>   what other people see: a board, a note, or a live project.
 *   ?me          owner mode — Rohit's phone client for the workspace, talking
 *                events.pull / events.push and replaying with the same
 *                work-core.js the Mac app runs.
 *
 * The only network it makes is the share endpoint and the media URLs it hands
 * back. No fonts, no analytics, no CDN. Everything the board needs is in
 * atlas.css, copied from the app by deploy.sh.
 *
 * Shared content is never trusted. Board HTML goes into an iframe with
 * `sandbox="allow-same-origin"` and NO allow-scripts, and it is scrubbed before
 * it gets there as well — see sanitizeBoardHTML. Markdown is escaped before a
 * single transform runs.
 *
 * The pure parts (markdown, sanitiser, camera, hit test, grouping) hang off
 * window.AtlasViewer so share/test.mjs can exercise them outside a browser.
 */
(function () {
  'use strict';

  // ================================================================ helpers

  const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ESCAPES[c]);

  const $ = sel => document.querySelector(sel);
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  };
  const clampNum = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  /** http, https and mailto only. Everything else, including javascript:, is dropped. */
  function safeLink(url) {
    const s = String(url == null ? '' : url).trim();
    // Control characters are how `java\tscript:` sneaks past a naive check.
    if (/[\u0000-\u001f]/.test(s)) return null;
    if (/^(https?:|mailto:)/i.test(s)) return s;
    return null;
  }

  const DAY = 86400000;
  function dayLabel(iso) {
    if (!iso) return '';
    const d = new Date(iso + 'T00:00:00');
    if (isNaN(d)) return iso;
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const diff = Math.round((d - today) / DAY);
    if (diff === 0) return 'Today';
    if (diff === 1) return 'Tomorrow';
    if (diff === -1) return 'Yesterday';
    if (diff > 1 && diff < 7) return d.toLocaleDateString(undefined, { weekday: 'long' });
    return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) +
      (d.getFullYear() !== today.getFullYear() ? ' ' + d.getFullYear() : '');
  }
  const isOverdue = iso => !!iso && iso < new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

  function ago(when) {
    const t = typeof when === 'number' ? when : Date.parse(when);
    if (!Number.isFinite(t)) return '';
    const s = Math.round((Date.now() - t) / 1000);
    if (s < 45) return 'just now';
    if (s < 5400) return Math.round(s / 60) + 'm ago';
    if (s < 79200) return Math.round(s / 3600) + 'h ago';
    if (s < 6 * DAY / 1000) return Math.round(s / 86400) + 'd ago';
    return new Date(t).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
  }

  // ================================================================ markdown (§1.2)
  //
  // Escape first, transform second. Nothing that came from the note can ever be
  // parsed as markup, because by the time any rule runs there is no markup left
  // in it — only entities.

  const CODE_MARK = '\u0000';

  function mdInline(raw, mediaBase) {
    let s = esc(raw);

    // Code spans are literal: pull them out before anything else can touch them.
    const codes = [];
    s = s.replace(/`([^`\n]+)`/g, (_, c) => CODE_MARK + (codes.push(c) - 1) + CODE_MARK);

    // Images before links — `![alt](x)` also matches the link rule.
    s = s.replace(/!\[([^\]\n]*)\]\(([^)\s]+)\)/g, (m, alt, url) => {
      const src = mediaUrl(url, mediaBase);
      return src ? `<img src="${esc(src)}" alt="${alt}" loading="lazy">` : '';
    });

    s = s.replace(/\[([^\]\n]*)\]\(([^)\s]+)\)/g, (m, text, url) => {
      const href = safeLink(unescapeEntities(url));
      if (!href) return text;
      return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer nofollow">${text || esc(href)}</a>`;
    });

    s = s.replace(/\*\*([^\n]+?)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*\w])\*([^*\n]+?)\*(?!\w)/g, '$1<em>$2</em>');

    return s.replace(new RegExp(CODE_MARK + '(\\d+)' + CODE_MARK, 'g'), (_, i) => `<code>${codes[+i]}</code>`);
  }

  // esc() ran first, so a URL arrives with &amp; in it; put it back before the
  // scheme check so `https://x?a=1&amp;b=2` is recognised as the http URL it is.
  const unescapeEntities = s => String(s).replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'");

  function safeDecode(s) { try { return decodeURIComponent(s); } catch { return s; } }

  /** `media/<file>` becomes a real URL; an absolute http(s) image stays as it is. */
  function mediaUrl(url, mediaBase) {
    const u = unescapeEntities(String(url || '').trim());
    if (/^https?:\/\//i.test(u)) return u;
    const m = /^(?:\.\/)?media\/([^/\\?#]+)$/.exec(u);
    if (m && mediaBase) return mediaBase.replace(/\/+$/, '') + '/' + encodeURIComponent(safeDecode(m[1]));
    return null;
  }

  function renderMarkdown(src, mediaBase) {
    const lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let i = 0;
    const inline = t => mdInline(t, mediaBase);

    while (i < lines.length) {
      const line = lines[i];

      if (/^\s*```/.test(line)) {
        const lang = line.replace(/^\s*```/, '').trim();
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
        i++;                                       // the closing fence, if there is one
        out.push(`<pre class="md-code"${lang ? ` data-lang="${esc(lang)}"` : ''}><code>${esc(buf.join('\n'))}</code></pre>`);
        continue;
      }

      const h = /^(#{1,3})\s+(.*)$/.exec(line);
      if (h) { const n = h[1].length; out.push(`<h${n + 1}>${inline(h[2].trim())}</h${n + 1}>`); i++; continue; }

      if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) { out.push('<hr>'); i++; continue; }

      if (/^\s*>\s?/.test(line)) {
        const buf = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ''));
        out.push(`<blockquote>${inline(buf.join(' ').trim())}</blockquote>`);
        continue;
      }

      // Checklists are a kind of bullet, so they have to be recognised first.
      if (/^\s*[-*]\s+\[[ xX]\]\s*/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+\[[ xX]\]\s*/.test(lines[i])) {
          const m = /^\s*[-*]\s+\[([ xX])\]\s*(.*)$/.exec(lines[i++]);
          const done = m[1].toLowerCase() === 'x';
          items.push(`<li class="${done ? 'done' : ''}"><span class="box" aria-hidden="true">${done ? '✓' : ''}</span>` +
            `<span>${inline(m[2])}</span></li>`);
        }
        out.push(`<ul class="md-check">${items.join('')}</ul>`);
        continue;
      }

      if (/^\s*[-*]\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\s*[-*]\s+/.test(lines[i]) && !/^\s*[-*]\s+\[[ xX]\]/.test(lines[i])) {
          items.push(`<li>${inline(lines[i++].replace(/^\s*[-*]\s+/, ''))}</li>`);
        }
        out.push(`<ul>${items.join('')}</ul>`);
        continue;
      }

      if (/^\s*\d+[.)]\s+/.test(line)) {
        const items = [];
        const start = parseInt(line, 10) || 1;
        while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
          items.push(`<li>${inline(lines[i++].replace(/^\s*\d+[.)]\s+/, ''))}</li>`);
        }
        out.push(`<ol${start !== 1 ? ` start="${start}"` : ''}>${items.join('')}</ol>`);
        continue;
      }

      if (!line.trim()) { i++; continue; }

      const buf = [];
      while (i < lines.length && lines[i].trim() &&
             !/^\s*(#{1,3}\s|[-*]\s|\d+[.)]\s|>|```|(-{3,}|\*{3,}|_{3,})\s*$)/.test(lines[i])) {
        buf.push(lines[i++]);
      }
      /* A single newline inside a paragraph is how the file happens to be
         wrapped, not something the writer meant. Two trailing spaces, or a
         trailing backslash, is the way to ask for a real line break. */
      const body = inline(buf.join('\n'))
        .replace(/(\s\s|\\)\n/g, '<br>')
        .replace(/\n/g, ' ');
      // A paragraph that is nothing but an image reads as a figure, not a sentence.
      out.push(/^<img [^>]*>$/.test(body) ? `<figure>${body}</figure>` : `<p>${body}</p>`);
    }
    return out.join('\n');
  }

  // ================================================================ board sanitiser
  //
  // Defence in depth. The iframe has no allow-scripts, so none of this is what
  // stops script running — the sandbox is. This is the second lock: if the frame
  // were ever misconfigured, or the HTML were ever rendered somewhere else,
  // there would still be nothing dangerous in it.

  const BANNED_TAGS = new Set([
    'SCRIPT', 'IFRAME', 'OBJECT', 'EMBED', 'LINK', 'META', 'BASE',
    'FORM', 'APPLET', 'FRAME', 'FRAMESET', 'NOSCRIPT', 'TEMPLATE', 'PORTAL',
  ]);
  const URL_ATTRS = new Set(['src', 'href', 'action', 'formaction', 'data', 'poster', 'background', 'ping']);
  const DROP_ATTRS = new Set(['srcdoc', 'sandbox', 'allow', 'http-equiv']);

  /** atlas-media:///Folder/Board.atlas/media/<name> — the app's private scheme. */
  function mediaNameFrom(url) {
    const m = /(?:^|[/\\])media[/\\]([A-Za-z0-9._-]+)$/.exec(String(url || ''));
    return m ? m[1] : null;
  }

  function sanitizeBoardHTML(html, mediaBase) {
    const doc = new DOMParser().parseFromString('<!doctype html><body>' + String(html || ''), 'text/html');
    const body = doc.body;
    const base = String(mediaBase || '').replace(/\/+$/, '');

    for (const node of Array.from(body.querySelectorAll('*'))) {
      // Already detached with an ancestor: skip rather than resurrect it.
      if (!node.isConnected && !body.contains(node)) continue;
      if (BANNED_TAGS.has(String(node.tagName).toUpperCase())) { node.remove(); continue; }

      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        const local = name.replace(/^.*:/, '');
        const value = attr.value;

        if (name.startsWith('on') || DROP_ATTRS.has(name)) { node.removeAttribute(attr.name); continue; }
        if (name === 'style' && /expression\s*\(|javascript\s*:|url\s*\(\s*['"]?\s*(javascript|data:text)/i.test(value)) {
          node.removeAttribute(attr.name); continue;
        }
        if (URL_ATTRS.has(local) || local === 'href') {
          const v = value.trim();
          const mediaName = /^atlas-media:/i.test(v) ? mediaNameFrom(v) : null;
          if (mediaName && base) node.setAttribute(attr.name, base + '/' + encodeURIComponent(mediaName));
          else if (/^#/.test(v)) { /* an in-document reference, e.g. an SVG marker */ }
          else if (/^data:image\/(png|jpeg|gif|webp);base64,/i.test(v)) { /* the app's browser fallback */ }
          else if (/^https?:\/\//i.test(v) && local !== 'href') { /* a remote image is fine */ }
          else node.removeAttribute(attr.name);
        }
      }

      /* The app emits `<img data-media="NAME">` with no src; the viewer is what
         knows where media lives. Links keep their URL in data-openurl and are
         opened by the parent page, because a sandboxed frame cannot. */
      const dm = node.getAttribute && node.getAttribute('data-media');
      if (dm && /^[A-Za-z0-9._-]+$/.test(dm) && base) {
        node.setAttribute('src', base + '/' + encodeURIComponent(dm));
        if (!node.getAttribute('alt')) node.setAttribute('alt', '');
        node.setAttribute('loading', 'lazy');
      }

      if (String(node.tagName).toUpperCase() === 'A') {
        // Nothing inside the frame can navigate; the parent handles the click.
        const href = safeLink(node.getAttribute('href') || '');
        node.removeAttribute('href');
        node.removeAttribute('target');
        if (href) node.setAttribute('data-openurl', href);
      }
      const open = node.getAttribute && node.getAttribute('data-openurl');
      if (open && !safeLink(open)) node.removeAttribute('data-openurl');

      /* Nothing in the frame is operable, so nothing in it should take focus:
         tabbing through a board would otherwise walk a long list of dead
         buttons before reaching the page's own controls. */
      if (/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(String(node.tagName).toUpperCase()) || node.hasAttribute('tabindex')) {
        node.setAttribute('tabindex', '-1');
      }
    }
    return body.innerHTML;
  }

  // ================================================================ camera

  const MIN_K = 0.04, MAX_K = 4;

  const Cam = {
    fit(vw, vh, W, H, pad) {
      pad = pad || 32;
      const k = clampNum(Math.min((vw - pad * 2) / W, (vh - pad * 2) / H), MIN_K, 1.25);
      return { k, x: (vw - W * k) / 2, y: (vh - H * k) / 2 };
    },
    /** Zoom about a screen point, so whatever is under the cursor stays there. */
    zoomAt(cam, sx, sy, factor) {
      const k = clampNum(cam.k * factor, MIN_K, MAX_K);
      const r = k / cam.k;
      return { k, x: sx - (sx - cam.x) * r, y: sy - (sy - cam.y) * r };
    },
    /** Never let the board be dragged entirely off screen. */
    clamp(cam, vw, vh, W, H) {
      const keep = Math.min(120, W * cam.k, H * cam.k);
      return {
        k: cam.k,
        x: clampNum(cam.x, keep - W * cam.k, vw - keep),
        y: clampNum(cam.y, keep - H * cam.k, vh - keep),
      };
    },
    toWorld: (cam, sx, sy) => ({ x: (sx - cam.x) / cam.k, y: (sy - cam.y) / cam.k }),
    toScreen: (cam, wx, wy) => ({ x: wx * cam.k + cam.x, y: wy * cam.k + cam.y }),
  };

  /** Topmost card under a point in board coordinates. Later cards paint over earlier ones. */
  function cardAt(cards, wx, wy) {
    for (let i = cards.length - 1; i >= 0; i--) {
      const c = cards[i];
      if (wx >= c.x && wx <= c.x + c.w && wy >= c.y && wy <= c.y + c.h) return c;
    }
    return null;
  }

  // ================================================================ comments

  /** Roots oldest first, each with its replies. Two levels, as the server enforces. */
  function threadComments(comments) {
    const roots = [], byId = new Map();
    const sorted = (comments || []).slice().sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
    for (const c of sorted) if (!c.parentId) { const t = { root: c, replies: [] }; byId.set(c.id, t); roots.push(t); }
    for (const c of sorted) if (c.parentId) { const t = byId.get(c.parentId); if (t) t.replies.push(c); else roots.push({ root: c, replies: [] }); }
    return roots;
  }

  /** anchor -> how many comments hang off it, for the pins on a board. */
  function countByAnchor(comments) {
    const out = new Map();
    for (const c of comments || []) {
      if (!c.anchor) continue;
      out.set(c.anchor, (out.get(c.anchor) || 0) + 1);
    }
    return out;
  }

  /** Who wrote this: Rohit, a collaborator, or one of the agents. */
  function speaker(by) {
    const s = String(by || '');
    if (s === 'me' || s === '') return { name: 'Rohit', kind: 'owner' };
    if (s.startsWith('@')) return { name: s.slice(1), kind: 'person' };
    return { name: s, kind: 'agent' };
  }

  const STATUSES = ['todo', 'doing', 'blocked', 'done'];
  const STATUS_LABEL = { todo: 'To do', doing: 'Doing', blocked: 'Blocked', done: 'Done' };

  function groupTasks(tasks) {
    const groups = STATUSES.map(s => ({ status: s, label: STATUS_LABEL[s], tasks: [] }));
    const at = Object.fromEntries(groups.map(g => [g.status, g]));
    for (const t of tasks || []) (at[t.status] || at.todo).tasks.push(t);
    return groups;
  }

  // ================================================================ api

  const ENDPOINT = ((window.ATLAS_SHARE && window.ATLAS_SHARE.endpoint) || '').replace(/\/+$/, '') || location.origin;

  async function api(action, body, ownerKey) {
    const headers = { 'content-type': 'application/json' };
    if (ownerKey) headers['x-atlas-owner'] = ownerKey;
    let res;
    try {
      res = await fetch(ENDPOINT, { method: 'POST', headers, body: JSON.stringify(Object.assign({ action }, body)) });
    } catch (e) {
      const err = new Error('offline');
      err.code = 'offline';
      throw err;
    }
    let data = null;
    try { data = await res.json(); } catch { /* an empty or broken body is handled below */ }
    if (!res.ok) {
      const err = new Error((data && data.error && data.error.message) || 'Something went wrong');
      err.code = (data && data.error && data.error.code) || 'http_' + res.status;
      err.status = res.status;
      throw err;
    }
    return data || {};
  }

  // ================================================================ tiny UI kit

  let toastTimer = 0;
  function toast(msg, kind) {
    const t = $('#toast');
    if (!t) return;
    t.textContent = msg;
    t.className = kind || '';
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, 3800);
  }

  const store = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : v; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window */ } },
    del(k) { try { localStorage.removeItem(k); } catch { /* ignore */ } },
  };

  /** A modal that returns what was typed, or null. Focus is trapped while it is open. */
  function ask(opts) {
    return new Promise(resolve => {
      const scrim = el('div', 'modal-scrim');
      const box = el('form', 'modal');
      box.setAttribute('role', 'dialog');
      box.setAttribute('aria-modal', 'true');
      box.setAttribute('aria-label', opts.title);
      box.innerHTML =
        `<h2>${esc(opts.title)}</h2>` +
        (opts.blurb ? `<p>${esc(opts.blurb)}</p>` : '') +
        `<input type="${opts.password ? 'password' : 'text'}" id="ask-input" autocomplete="${opts.password ? 'current-password' : 'nickname'}"` +
        ` placeholder="${esc(opts.placeholder || '')}" maxlength="${opts.maxlength || 40}" required>` +
        `<div class="modal-row">` +
        (opts.cancel ? `<button type="button" class="ghost" data-cancel>Cancel</button>` : '') +
        `<button type="submit" class="go">${esc(opts.submit || 'Continue')}</button></div>`;
      scrim.appendChild(box);
      document.body.appendChild(scrim);
      const input = box.querySelector('#ask-input');
      if (opts.value) input.value = opts.value;
      setTimeout(() => input.focus(), 30);

      const close = v => { scrim.remove(); document.removeEventListener('keydown', onKey, true); resolve(v); };
      const onKey = e => {
        if (e.key === 'Escape' && opts.cancel) { e.preventDefault(); close(null); }
        if (e.key === 'Tab') {
          const f = box.querySelectorAll('input, button');
          const first = f[0], last = f[f.length - 1];
          if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
          else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
        }
      };
      document.addEventListener('keydown', onKey, true);
      const submit = () => { const v = input.value.trim(); if (v) close(v); };
      box.addEventListener('submit', e => { e.preventDefault(); submit(); });
      // Implicit form submission is not something to rely on inside a modal.
      input.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); submit(); } });
      const cancel = box.querySelector('[data-cancel]');
      if (cancel) cancel.addEventListener('click', () => close(null));
    });
  }

  function whoAmI(force) {
    const saved = store.get('atlas.viewer.name', '');
    if (saved && !force) return Promise.resolve(saved);
    return ask({
      title: 'What should people call you?',
      blurb: 'Shown next to anything you write here. Nothing else is asked for, and nothing leaves this page.',
      placeholder: 'Your name',
      submit: 'Start',
      value: saved,
      cancel: !!saved,
    }).then(v => {
      if (v) store.set('atlas.viewer.name', v);
      return v || saved;
    });
  }

  function fullPage(title, blurb, extraHTML) {
    $('#top').hidden = true;
    $('#panelBtn').hidden = true;
    const main = $('#main');
    main.className = 'centre';
    main.innerHTML = `<div class="empty"><h2>${esc(title)}</h2><p>${esc(blurb)}</p>${extraHTML || ''}</div>`;
  }

  // ================================================================ share mode

  const S = {
    token: '', me: '', kind: '', title: '',
    payload: null, mediaBase: '', comments: [], updatedAt: '',
    anchor: null, replyTo: null, panelOpen: false,
    cam: { x: 0, y: 0, k: 1 }, links: [], pending: [],
    poll: 0, busy: false, dead: false,
  };

  // ---------------------------------------------------------------- loading

  async function shareBoot(tokenFromUrl) {
    S.token = tokenFromUrl;
    try {
      await load();
    } catch (e) {
      if (e.status === 404) return gone();
      return offlinePage(e);
    }
    // Draw first, ask second: the thing someone followed a link for should be
    // on the screen before they are asked anything.
    renderAll();
    startPolling();
    S.me = await whoAmI(false);
    renderMain();
    renderPanel();
  }

  async function load() {
    const d = await api('get', { token: S.token });
    S.kind = d.kind;
    S.title = d.title;
    S.payload = d.payload;
    S.mediaBase = d.mediaBase;
    S.comments = d.comments || [];
    S.updatedAt = d.updatedAt;
    document.title = (d.title || 'Atlas') + ' — Atlas';
  }

  function gone() {
    S.dead = true;
    stopPolling();
    document.title = 'Not shared — Atlas';
    fullPage('This link is no longer shared',
      'Whoever sent it to you has stopped sharing this, or the link was mistyped. Ask them for a new one.');
  }

  function offlinePage(e) {
    fullPage('Cannot reach Atlas',
      e && e.code === 'offline' ? 'You appear to be offline. This page will keep trying.' : 'Something went wrong loading this link.',
      '<button type="button" class="go" id="retry">Try again</button>');
    const b = $('#retry');
    if (b) b.addEventListener('click', () => location.reload());
    setTimeout(() => { if (navigator.onLine) location.reload(); }, 8000);
  }

  function startPolling() {
    stopPolling();
    // 15s while someone is looking, nothing at all when the tab is in the
    // background — a share link left open in a tab for a week should cost nothing.
    S.poll = setInterval(() => { if (!document.hidden) refresh(); }, 15000);
    document.addEventListener('visibilitychange', onVisible);
  }
  function stopPolling() { clearInterval(S.poll); S.poll = 0; document.removeEventListener('visibilitychange', onVisible); }
  function onVisible() { if (!document.hidden) refresh(); }

  async function refresh() {
    if (S.busy || S.dead) return;
    S.busy = true;
    try {
      const before = S.updatedAt;
      const beforeComments = S.comments.length;
      await load();
      // The board's iframe is expensive and holds the camera; only rebuild the
      // whole thing when the content really changed.
      if (S.kind === 'project') renderMain();
      else if (S.updatedAt !== before) renderMain();
      if (S.updatedAt !== before || S.comments.length !== beforeComments) { renderPanel(); renderPins(); }
      updateCount();
      $('#main').classList.remove('stale');
    } catch (e) {
      if (e.status === 404) return gone();
      $('#main').classList.add('stale');
    } finally {
      S.busy = false;
    }
  }

  // ---------------------------------------------------------------- chrome

  function renderAll() {
    $('#top').hidden = false;
    $('#title').textContent = S.title || 'Untitled';
    $('#subtitle').textContent = 'Shared from Atlas';
    $('#panelBtn').hidden = false;
    $('#panelBtnLabel').textContent = S.kind === 'project' ? 'Messages' : 'Comments';
    $('#panel').setAttribute('aria-label', S.kind === 'project' ? 'Messages' : 'Comments');
    $('#zoomtools').hidden = S.kind !== 'board';
    renderMain();
    renderPanel();
    updateCount();
    wireChrome();
  }

  function updateCount() {
    const n = S.kind === 'project'
      ? ((S.payload && S.payload.messages) || []).length
      : S.comments.length;
    const b = $('#panelCount');
    b.textContent = String(n);
    b.hidden = n === 0;
  }

  let chromeWired = false;
  function wireChrome() {
    if (chromeWired) return;
    chromeWired = true;
    $('#panelBtn').addEventListener('click', () => togglePanel(!S.panelOpen));
    $('#scrim').addEventListener('click', () => togglePanel(false));
    $('#zoomtools').addEventListener('click', e => {
      const b = e.target.closest('[data-cam]');
      if (!b) return;
      const box = $('#stagewrap');
      if (!box) return;
      const r = box.getBoundingClientRect();
      if (b.dataset.cam === 'fit' || b.dataset.cam === 'reset') return fitBoard();
      moveCam(Cam.zoomAt(S.cam, r.width / 2, r.height / 2, b.dataset.cam === 'in' ? 1.25 : 1 / 1.25), true);
    });
    document.addEventListener('keydown', e => {
      if (e.key === 'Escape' && S.panelOpen) { togglePanel(false); $('#panelBtn').focus(); }
    });
  }

  function togglePanel(open) {
    S.panelOpen = open;
    const panel = $('#panel');
    panel.hidden = !open;
    $('#scrim').hidden = !open;
    document.body.classList.toggle('panel-open', open);
    $('#panelBtn').setAttribute('aria-expanded', String(open));
    if (open) {
      renderPanel();
      const f = panel.querySelector('textarea, button');
      if (f && window.innerWidth <= 820) setTimeout(() => f.focus(), 60);
    } else {
      S.replyTo = null;
    }
  }

  // ---------------------------------------------------------------- main content

  function renderMain() {
    const main = $('#main');
    main.className = S.kind === 'board' ? 'board-main' : 'doc-main';
    if (S.kind === 'board') renderBoard(main);
    else if (S.kind === 'note') renderNote(main);
    else renderProject(main);
  }

  // ------------------------------------------------- note

  function renderNote(main) {
    main.innerHTML = '<article class="note" id="note"></article>';
    $('#note').innerHTML = renderMarkdown(S.payload.markdown, S.mediaBase);
    // A note is one thread: nothing to anchor to.
    S.anchor = null;
  }

  // ------------------------------------------------- board

  function boardSrcdoc() {
    const p = S.payload;
    const attrs = p.attrs || {};
    const attrStr = ['surface', 'shadow', 'arrows', 'theme']
      .filter(k => attrs[k]).map(k => ` data-${k}="${esc(attrs[k])}"`).join('');
    const cssHref = new URL('atlas.css', location.href).href;
    const clean = sanitizeBoardHTML(p.html, S.mediaBase);

    return `<!doctype html><html${attrStr}><head><meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<link rel="stylesheet" href="${esc(cssHref)}">
<style>${String(p.css || '')}</style>
<style>
  html,body{height:auto;overflow:visible;background:transparent;-webkit-user-select:none;user-select:none}
  body{width:${Number(p.width)}px;height:${Number(p.height)}px;position:relative;margin:0}
  #dots{position:absolute;inset:0;pointer-events:none}
  #viewport{position:absolute;left:0;top:0;transform:none}
  /* Editing chrome never belongs in a published board, but strip it here too so
     an older app that still emits it cannot make the page look half-built. A
     checklist's boxes are content, not chrome, so they stay — just inert. */
  .adder,.rz,.dot,.grip,.draghandle{display:none!important}
  button,a,input,select,textarea{pointer-events:none!important}
  .card{transition:none}
  .cmp.toggle .tbody,.cmp.accordion .body{grid-template-rows:1fr!important;transition:none}
  .cmp.toggle .tbody>.tinner,.cmp.accordion .body>div{overflow:visible}
  img{max-width:100%}
</style></head>
<body><div id="dots"></div><div id="viewport">${clean}</div></body></html>`;
  }

  function renderBoard(main) {
    const p = S.payload;
    const bg = (/--canvas\s*:\s*([^;}]+)/.exec(String(p.css || '')) || [])[1];
    main.innerHTML =
      `<div id="stagewrap"${bg ? ` style="background:${esc(bg.trim())}"` : ''}>
         <div id="world">
           <iframe id="frame" title="${esc(S.title)}" sandbox="allow-same-origin" scrolling="no"
                   width="${Number(p.width)}" height="${Number(p.height)}"></iframe>
         </div>
         <div id="hit" tabindex="0" role="application"
              aria-label="Board. Drag to pan, pinch or ⌘-scroll to zoom, click a card to comment on it."></div>
         <div id="pinlayer"></div>
       </div>`;

    const frame = $('#frame');
    frame.addEventListener('load', () => {
      frame.classList.add('ready');
      collectLinks(frame);
    });
    frame.srcdoc = boardSrcdoc();

    wireBoardGestures();
    fitBoard();
    renderPins();
  }

  /** Link hotspots, read out of the frame — it cannot open them itself. */
  function collectLinks(frame) {
    S.links = [];
    try {
      const doc = frame.contentDocument;
      if (!doc) return;
      for (const n of doc.querySelectorAll('[data-openurl]')) {
        const url = safeLink(n.getAttribute('data-openurl'));
        if (!url) continue;
        const r = n.getBoundingClientRect();
        if (r.width < 4 || r.height < 4) continue;
        S.links.push({ url, x: r.left + doc.documentElement.scrollLeft, y: r.top + doc.documentElement.scrollTop, w: r.width, h: r.height });
      }
    } catch { /* if the frame is not readable, links simply do nothing */ }
  }

  function boardSize() {
    return { W: Number(S.payload.width) || 1, H: Number(S.payload.height) || 1 };
  }

  function fitBoard() {
    const box = $('#stagewrap');
    if (!box) return;
    const r = box.getBoundingClientRect();
    const { W, H } = boardSize();
    setCam(Cam.fit(r.width, r.height, W, H, window.innerWidth < 640 ? 14 : 40), true);
    fitted = true;
  }

  let settleTimer = 0;
  let fitted = true;          // true while the camera is still where fit put it

  function setCam(cam, settle) {
    const box = $('#stagewrap');
    if (!box) return;
    const r = box.getBoundingClientRect();
    const { W, H } = boardSize();
    S.cam = Cam.clamp(cam, r.width, r.height, W, H);
    const world = $('#world');
    world.style.transform = `translate(${S.cam.x}px, ${S.cam.y}px) scale(${S.cam.k})`;
    $('#zoomLabel').textContent = Math.round(S.cam.k * 100) + '%';
    renderPins();

    /* Crispness. While a gesture is running the layer is promoted so the frames
       are cheap; the moment it stops, the promotion is dropped so the browser
       re-rasterises the iframe's text at the scale it is actually drawn at.
       Leaving will-change on is exactly what leaves zoomed-in text fuzzy. */
    world.classList.add('gesturing');
    clearTimeout(settleTimer);
    settleTimer = setTimeout(() => world.classList.remove('gesturing'), settle ? 220 : 160);
  }

  /** A camera move the reader asked for: it stops Fit reasserting itself. */
  function moveCam(cam, settle) { fitted = false; setCam(cam, settle); }

  function wireBoardGestures() {
    const hit = $('#hit');
    const box = $('#stagewrap');
    const pointers = new Map();
    let dragging = false, moved = 0, last = null, pinch = null;

    const local = e => {
      const r = box.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    hit.addEventListener('pointerdown', e => {
      hit.setPointerCapture(e.pointerId);
      pointers.set(e.pointerId, local(e));
      if (pointers.size === 1) { dragging = true; moved = 0; last = local(e); }
      if (pointers.size === 2) {
        const [a, b] = [...pointers.values()];
        pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), c: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
        dragging = false;
      }
    });

    hit.addEventListener('pointermove', e => {
      if (!pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, local(e));

      if (pointers.size === 2 && pinch) {
        const [a, b] = [...pointers.values()];
        const d = Math.hypot(a.x - b.x, a.y - b.y);
        const c = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        if (pinch.d > 0) {
          let cam = Cam.zoomAt(S.cam, pinch.c.x, pinch.c.y, d / pinch.d);
          cam = { k: cam.k, x: cam.x + (c.x - pinch.c.x), y: cam.y + (c.y - pinch.c.y) };
          moveCam(cam);
        }
        pinch = { d, c };
        return;
      }

      if (!dragging) return;
      const p = local(e);
      const dx = p.x - last.x, dy = p.y - last.y;
      moved += Math.abs(dx) + Math.abs(dy);
      last = p;
      if (moved > 4) {
        box.classList.add('panning');
        moveCam({ k: S.cam.k, x: S.cam.x + dx, y: S.cam.y + dy });
      }
    });

    const end = e => {
      if (pointers.has(e.pointerId)) pointers.delete(e.pointerId);
      if (pointers.size < 2) pinch = null;
      if (pointers.size === 0) {
        box.classList.remove('panning');
        // A press that went nowhere is a click on whatever is underneath.
        if (dragging && moved <= 4) clickBoard(local(e));
        dragging = false;
      }
    };
    hit.addEventListener('pointerup', end);
    hit.addEventListener('pointercancel', end);

    hit.addEventListener('wheel', e => {
      e.preventDefault();
      // A trackpad pinch arrives as a wheel event with ctrlKey set; so does ⌘/⌃-scroll.
      if (e.ctrlKey || e.metaKey) {
        const p = local(e);
        moveCam(Cam.zoomAt(S.cam, p.x, p.y, Math.exp(-e.deltaY * 0.01)));
      } else {
        moveCam({ k: S.cam.k, x: S.cam.x - e.deltaX, y: S.cam.y - e.deltaY });
      }
    }, { passive: false });

    // Everything the pointer does, the keyboard can do too.
    hit.addEventListener('keydown', e => {
      const step = e.shiftKey ? 220 : 70;
      const moves = { ArrowLeft: [step, 0], ArrowRight: [-step, 0], ArrowUp: [0, step], ArrowDown: [0, -step] };
      if (moves[e.key]) { e.preventDefault(); moveCam({ k: S.cam.k, x: S.cam.x + moves[e.key][0], y: S.cam.y + moves[e.key][1] }, true); return; }
      const r = box.getBoundingClientRect();
      if (e.key === '+' || e.key === '=') { e.preventDefault(); moveCam(Cam.zoomAt(S.cam, r.width / 2, r.height / 2, 1.25), true); }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); moveCam(Cam.zoomAt(S.cam, r.width / 2, r.height / 2, 1 / 1.25), true); }
      if (e.key === '0') { e.preventDefault(); fitBoard(); }
    });

    /* The stage also changes size when the comments panel docks beside it on a
       desktop, which is not a window resize, so watch the element itself. If the
       camera is still where Fit put it, fit it again — otherwise the board slides
       half under the panel. If the reader has moved it themselves, leave it
       alone and only stop it escaping. */
    let resizeTimer = 0;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        if (!$('#stagewrap')) return;
        if (fitted) fitBoard(); else setCam(S.cam, true);
      }, 120);
    };
    window.addEventListener('resize', onResize);
    if (window.ResizeObserver) new ResizeObserver(onResize).observe(box);
  }

  function clickBoard(p) {
    const w = Cam.toWorld(S.cam, p.x, p.y);
    for (const l of S.links) {
      if (w.x >= l.x && w.x <= l.x + l.w && w.y >= l.y && w.y <= l.y + l.h) {
        window.open(l.url, '_blank', 'noopener,noreferrer');
        return;
      }
    }
    const card = cardAt(S.payload.cards || [], w.x, w.y);
    openThread(card ? card.id : null);
  }

  function openThread(anchor) {
    S.anchor = anchor;
    S.replyTo = null;
    togglePanel(true);
    renderPins();
  }

  function renderPins() {
    const layer = $('#pinlayer');
    if (!layer) return;
    const counts = countByAnchor(S.comments);
    const box = $('#stagewrap').getBoundingClientRect();
    const frag = document.createDocumentFragment();

    for (const c of S.payload.cards || []) {
      const n = counts.get(c.id) || 0;
      const selected = S.anchor === c.id;
      if (!n && !selected) continue;
      const tl = Cam.toScreen(S.cam, c.x + c.w, c.y);
      if (tl.x < -60 || tl.y < -60 || tl.x > box.width + 60 || tl.y > box.height + 60) continue;

      if (selected) {
        const o = Cam.toScreen(S.cam, c.x, c.y);
        const ring = el('div', 'cardring');
        ring.style.cssText = `left:${o.x}px;top:${o.y}px;width:${c.w * S.cam.k}px;height:${c.h * S.cam.k}px`;
        frag.appendChild(ring);
      }
      if (n || selected) {
        const pin = el('button', 'pin' + (selected ? ' on' : ''), n ? String(n) : '+');
        pin.type = 'button';
        pin.style.cssText = `left:${tl.x}px;top:${tl.y}px`;
        pin.title = n ? `${n} comment${n === 1 ? '' : 's'} on this card` : 'Comment on this card';
        pin.setAttribute('aria-label', pin.title);
        pin.addEventListener('click', ev => { ev.stopPropagation(); openThread(c.id); });
        frag.appendChild(pin);
      }
    }
    layer.replaceChildren(frag);
  }

  // ------------------------------------------------- project

  function renderProject(main) {
    const p = S.payload;
    const tasks = p.tasks || [];
    const done = tasks.filter(t => t.status === 'done').length;
    const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
    const overdue = tasks.filter(t => t.status !== 'done' && isOverdue(t.due));
    const soon = tasks
      .filter(t => t.status !== 'done' && t.due && !isOverdue(t.due))
      .sort((a, b) => (a.due < b.due ? -1 : 1));

    const deadline = overdue.length
      ? `<div class="banner warn"><b>${overdue.length} overdue</b><span>${esc(overdue.slice(0, 3).map(t => t.title).join(' · '))}</span></div>`
      : soon.length
        ? `<div class="banner"><b>Next up ${esc(dayLabel(soon[0].due))}</b><span>${esc(soon[0].title)}</span></div>`
        : '';

    main.innerHTML =
      `<div class="project">
        <div class="progress" role="group" aria-label="Progress">
          <div class="bar"><i style="width:${pct}%"></i></div>
          <p>${done} of ${tasks.length} done${p.people && p.people.length ? ` · ${esc(p.people.map(x => x.slice(1)).join(', '))}` : ''}</p>
        </div>
        ${deadline}
        ${p.project && p.project.notes ? `<div class="pnotes">${renderMarkdown(p.project.notes, S.mediaBase)}</div>` : ''}
        <div id="tasklist"></div>
      </div>`;

    const list = $('#tasklist');
    for (const g of groupTasks(tasks)) {
      if (!g.tasks.length) continue;
      const sec = el('section', 'tgroup');
      sec.innerHTML = `<h2>${esc(g.label)} <span>${g.tasks.length}</span></h2>`;
      const ul = el('ul', 'tasks');
      for (const t of g.tasks) ul.appendChild(taskRow(t));
      sec.appendChild(ul);
      list.appendChild(sec);
    }
    if (!tasks.length) list.innerHTML = '<p class="quiet">No tasks in this project yet.</p>';
  }

  function mine(task) {
    const a = String(task.assignee || '').trim().toLowerCase();
    return !!S.me && a === ('@' + S.me.trim()).toLowerCase();
  }

  function taskRow(t) {
    const li = el('li', 'task' + (t.status === 'done' ? ' is-done' : '') + (mine(t) ? ' is-mine' : ''));
    li.dataset.id = t.id;

    const head = el('div', 'task-head');
    if (mine(t)) {
      const sel = el('select', 'status');
      sel.setAttribute('aria-label', `Status of ${t.title}`);
      for (const s of STATUSES) {
        const o = el('option', null, STATUS_LABEL[s]);
        o.value = s;
        if (s === t.status) o.selected = true;
        sel.appendChild(o);
      }
      sel.addEventListener('change', () => setTaskStatus(t, sel.value, sel));
      head.appendChild(sel);
    } else {
      head.appendChild(el('span', 'dot s-' + t.status, ''));
    }

    const body = el('div', 'task-body');
    body.appendChild(el('p', 'task-title', t.title || 'Untitled'));

    const chips = el('div', 'chips');
    if (t.assignee) {
      chips.appendChild(el('span', 'chip' + (mine(t) ? ' you' : ''), mine(t) ? 'You' : speaker(t.assignee).name));
    }
    if (t.due) {
      const late = t.status !== 'done' && isOverdue(t.due);
      const c = el('span', 'chip due' + (late ? ' late' : ''), (late ? 'Overdue · ' : '') + dayLabel(t.due));
      c.title = t.due;
      chips.appendChild(c);
    }
    if (t.priority >= 2) chips.appendChild(el('span', 'chip pri', t.priority >= 3 ? 'Urgent' : 'High'));
    if (chips.children.length) body.appendChild(chips);

    head.appendChild(body);

    const talk = el('button', 'task-talk', 'Reply');
    talk.type = 'button';
    talk.title = 'Say something about this task';
    talk.addEventListener('click', () => {
      togglePanel(true);
      const box = $('#composer');
      if (box) { box.value = `Re: ${t.title} — `; box.focus(); box.setSelectionRange(box.value.length, box.value.length); }
    });
    head.appendChild(talk);

    li.appendChild(head);
    return li;
  }

  async function setTaskStatus(task, status, control) {
    const was = task.status;
    if (was === status) return;
    task.status = status;                      // optimistic
    control.disabled = true;
    renderMain();
    try {
      await api('task', { token: S.token, author: S.me, taskId: task.id, status });
      toast(`Marked “${task.title}” ${STATUS_LABEL[status].toLowerCase()}`);
      refresh();
    } catch (e) {
      task.status = was;                       // rollback
      renderMain();
      toast(e.code === 'forbidden' ? 'That task is not assigned to you' : 'Could not save that — try again', 'bad');
    }
  }

  // ---------------------------------------------------------------- the panel

  function renderPanel() {
    const panel = $('#panel');
    if (panel.hidden && !S.panelOpen) return;
    panel.innerHTML = '';

    const head = el('div', 'panel-head');
    const h = el('h2', null, S.kind === 'project' ? 'Message board' : 'Comments');
    head.appendChild(h);
    const close = el('button', 'icon', '✕');
    close.type = 'button';
    close.setAttribute('aria-label', 'Close');
    close.addEventListener('click', () => { togglePanel(false); $('#panelBtn').focus(); });
    head.appendChild(close);
    panel.appendChild(head);

    if (S.kind === 'project') renderMessages(panel);
    else renderComments(panel);
  }

  // ------------------------------------------------- comments (board, note)

  function renderComments(panel) {
    if (S.kind === 'board') {
      const bar = el('div', 'panel-filter');
      const all = el('button', S.anchor ? '' : 'on', 'Whole board');
      all.type = 'button';
      all.addEventListener('click', () => openThread(null));
      bar.appendChild(all);
      if (S.anchor) {
        const one = el('button', 'on', 'This card');
        one.type = 'button';
        bar.appendChild(one);
      } else {
        bar.appendChild(el('span', 'hint', 'Click a card to comment on it'));
      }
      panel.appendChild(bar);
    }

    const list = el('div', 'threads');
    const shown = S.comments.filter(c => (S.anchor ? c.anchor === S.anchor : true));
    const threads = threadComments(shown);

    if (!threads.length) {
      list.appendChild(el('p', 'quiet', S.anchor ? 'Nothing on this card yet. Say the first thing.' : 'No comments yet. Say the first thing.'));
    }

    for (const t of threads) {
      const wrap = el('div', 'thread' + (t.root.resolved ? ' resolved' : ''));
      if (t.root.resolved) {
        const sum = el('button', 'resolved-head');
        sum.type = 'button';
        sum.innerHTML = `<span class="tick" aria-hidden="true">✓</span> Resolved — <b>${esc(t.root.author)}</b>: ${esc(t.root.body.slice(0, 60))}${t.root.body.length > 60 ? '…' : ''}`;
        sum.setAttribute('aria-expanded', 'false');
        sum.addEventListener('click', () => {
          const open = wrap.classList.toggle('open');
          sum.setAttribute('aria-expanded', String(open));
        });
        wrap.appendChild(sum);
      }
      const inner = el('div', 'thread-body');
      inner.appendChild(commentEl(t.root));
      for (const r of t.replies) inner.appendChild(commentEl(r, true));

      const reply = el('button', 'linkish', 'Reply');
      reply.type = 'button';
      reply.addEventListener('click', () => {
        S.replyTo = t.root.id;
        renderPanel();
        const box = $('#composer');
        if (box) box.focus();
      });
      inner.appendChild(reply);
      wrap.appendChild(inner);
      list.appendChild(wrap);
    }
    panel.appendChild(list);
    panel.appendChild(composer(postComment, S.replyTo
      ? 'Write a reply…'
      : S.anchor ? 'Comment on this card…' : 'Write a comment…'));
    toBottom(list);
  }

/* A conversation reads bottom-up: what was just said should be the thing on
   screen, not something the composer is sitting on top of. */
  function toBottom(list) {
    requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
  }

  function commentEl(c, isReply) {
    const box = el('div', 'comment' + (isReply ? ' reply' : '') + (c.pending ? ' pending' : '') + (c.failed ? ' failed' : ''));
    const head = el('p', 'comment-head');
    head.innerHTML = `<b>${esc(c.author)}</b>${c.isOwner ? '<span class="badge owner">author</span>' : ''}` +
      `<time>${esc(c.pending ? 'sending…' : ago(c.createdAt))}</time>`;
    box.appendChild(head);
    const body = el('p', 'comment-body');
    body.textContent = c.body;
    box.appendChild(body);
    if (c.failed) {
      const again = el('button', 'linkish bad', 'Failed — tap to retry');
      again.type = 'button';
      again.addEventListener('click', () => { S.comments = S.comments.filter(x => x !== c); postComment(c.body, c.anchor, c.parentId); });
      box.appendChild(again);
    }
    return box;
  }

  async function postComment(text, anchorOverride, parentOverride) {
    const anchor = anchorOverride !== undefined ? anchorOverride : S.anchor;
    const parentId = parentOverride !== undefined ? parentOverride : S.replyTo;
    if (!S.me) { S.me = await whoAmI(true); if (!S.me) return; }

    const temp = {
      id: 'tmp_' + Math.random().toString(36).slice(2), author: S.me, body: text,
      anchor: anchor || null, parentId: parentId || null, isOwner: false, resolved: false,
      createdAt: new Date().toISOString(), pending: true,
    };
    S.comments = S.comments.concat([temp]);
    S.replyTo = null;
    renderPanel();
    renderPins();
    updateCount();

    try {
      const r = await api('comment', { token: S.token, author: S.me, body: text, anchor: anchor || null, parentId: parentId || null });
      S.comments = S.comments.map(c => (c === temp ? r.comment : c));
    } catch (e) {
      if (e.status === 404) return gone();
      temp.pending = false;
      temp.failed = true;
      toast(e.code === 'rate_limited' ? e.message : 'Could not post that', 'bad');
    }
    renderPanel();
    renderPins();
    updateCount();
  }

  // ------------------------------------------------- messages (project)

  function renderMessages(panel) {
    const msgs = (S.payload && S.payload.messages) || [];
    const roots = msgs.filter(m => !m.replyTo);
    const repliesOf = id => msgs.filter(m => m.replyTo === id);

    const list = el('div', 'threads');
    if (!roots.length) list.appendChild(el('p', 'quiet', 'Nothing on the board yet. Start the conversation.'));

    for (const m of roots) {
      const wrap = el('div', 'thread');
      wrap.appendChild(messageEl(m));
      for (const r of repliesOf(m.id)) wrap.appendChild(messageEl(r, true));
      const reply = el('button', 'linkish', 'Reply');
      reply.type = 'button';
      reply.addEventListener('click', () => {
        S.replyTo = m.id;
        renderPanel();
        const box = $('#composer');
        if (box) box.focus();
      });
      wrap.appendChild(reply);
      list.appendChild(wrap);
    }
    panel.appendChild(list);

    const replyingTo = S.replyTo && msgs.find(m => m.id === S.replyTo);
    if (replyingTo) {
      const note = el('div', 'replying');
      note.innerHTML = `Replying to <b>${esc(speaker(replyingTo.by).name)}</b>`;
      const x = el('button', 'icon', '✕');
      x.type = 'button';
      x.setAttribute('aria-label', 'Stop replying');
      x.addEventListener('click', () => { S.replyTo = null; renderPanel(); });
      note.appendChild(x);
      panel.appendChild(note);
    }
    panel.appendChild(composer(postMessage, S.replyTo ? 'Write a reply…' : 'Write to everyone on this project…'));
    toBottom(list);
  }

  function messageEl(m, isReply) {
    const who = speaker(m.by);
    const box = el('div', 'comment' + (isReply ? ' reply' : '') + (m.pending ? ' pending' : ''));
    const head = el('p', 'comment-head');
    head.innerHTML = `<b>${esc(who.name)}</b>` +
      (who.kind === 'owner' ? '<span class="badge owner">author</span>' : '') +
      (who.kind === 'agent' ? '<span class="badge agent">agent</span>' : '') +
      (m.needsReply && !m.resolved ? '<span class="badge need">needs a reply</span>' : '') +
      `<time>${esc(m.pending ? 'sending…' : ago(m.created))}</time>`;
    box.appendChild(head);
    const body = el('p', 'comment-body');
    body.textContent = m.text || '';
    box.appendChild(body);
    return box;
  }

  async function postMessage(text) {
    if (!S.me) { S.me = await whoAmI(true); if (!S.me) return; }
    const replyTo = S.replyTo;
    const temp = {
      id: 'tmp_' + Math.random().toString(36).slice(2), by: '@' + S.me, text,
      channel: S.payload.project.id, kind: 'note', replyTo: replyTo || null,
      created: Date.now(), pending: true,
    };
    S.payload.messages = (S.payload.messages || []).concat([temp]);
    S.replyTo = null;
    renderPanel();
    updateCount();
    try {
      await api('message', { token: S.token, author: S.me, text, replyTo: replyTo || null });
      await refresh();
      renderPanel();
    } catch (e) {
      if (e.status === 404) return gone();
      S.payload.messages = S.payload.messages.filter(m => m !== temp);
      renderPanel();
      updateCount();
      toast(e.code === 'rate_limited' ? e.message : 'Could not send that', 'bad');
    }
  }

  function composer(send, placeholder) {
    const form = el('form', 'composer');
    const ta = el('textarea');
    ta.id = 'composer';
    ta.rows = 2;
    ta.maxLength = 4000;
    ta.placeholder = placeholder;
    ta.setAttribute('aria-label', placeholder);
    const row = el('div', 'composer-row');
    const who = el('button', 'linkish who', S.me ? `as ${S.me}` : 'set your name');
    who.type = 'button';
    who.addEventListener('click', async () => { const v = await whoAmI(true); if (v) { S.me = v; renderMain(); renderPanel(); } });
    const go = el('button', 'go', 'Send');
    go.type = 'submit';
    row.appendChild(who);
    row.appendChild(go);
    form.appendChild(ta);
    form.appendChild(row);

    const submit = () => {
      const v = ta.value.trim();
      if (!v) return;
      ta.value = '';
      send(v);
    };
    form.addEventListener('submit', e => { e.preventDefault(); submit(); });
    // ⌘/⌃-Enter sends, plain Enter makes a new line — the convention everywhere else.
    ta.addEventListener('keydown', e => {
      if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submit(); }
    });
    ta.addEventListener('input', () => {
      ta.style.height = 'auto';
      ta.style.height = Math.min(200, ta.scrollHeight) + 'px';
    });
    return form;
  }

  // ================================================================ owner mode (?me)
  //
  // Rohit's phone client. Same events, same reducer, no app bundle. The workspace
  // key is the owner key; it is kept in localStorage on this device only and can
  // be forgotten from the screen it unlocks.

  const O = {
    key: '', seq: 0, state: null, route: { name: 'projects', id: null },
    poll: 0, busy: false, queue: [], sending: false,
  };

  async function ownerBoot() {
    document.title = 'Atlas';
    O.key = store.get('atlas.workspaceKey', '');
    if (!O.key) {
      const v = await ask({
        title: 'Your workspace key',
        blurb: 'The key from ~/Atlas/.atlas/share.json. It is kept on this device and sent only to your own endpoint.',
        placeholder: 'Workspace key',
        submit: 'Unlock',
        password: true,
        maxlength: 200,
      });
      if (!v) return ownerBoot();
      O.key = v;
    }

    $('#top').hidden = false;
    $('#title').textContent = 'Workspace';
    $('#subtitle').textContent = 'connecting…';
    $('#main').className = 'owner-main';
    $('#main').innerHTML = '<p class="quiet centre-p">Loading…</p>';

    try {
      O.state = WorkCore.empty();
      await pull();
    } catch (e) {
      store.del('atlas.workspaceKey');
      O.key = '';
      fullPage('That key was not accepted',
        e.status === 401 || e.status === 403 ? 'Check the key in ~/Atlas/.atlas/share.json and try again.' : 'Could not reach the server.',
        '<button type="button" class="go" id="retry">Try again</button>');
      $('#retry').addEventListener('click', () => location.reload());
      return;
    }

    store.set('atlas.workspaceKey', O.key);
    window.addEventListener('hashchange', () => { readRoute(); renderOwner(); });
    readRoute();
    renderOwner();

    // 5s while looking, nothing when hidden.
    O.poll = setInterval(() => { if (!document.hidden) ownerRefresh(); }, 5000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) ownerRefresh(); });
  }

  async function pull() {
    // Loop until the server stops handing back a full page.
    for (;;) {
      const r = await api('events.pull', { since: O.seq }, O.key);
      for (const e of r.events) { WorkCore.reduce(O.state, e); O.seq = Math.max(O.seq, e.seq); }
      // Not r.seq: that is read after the page, so an event committed in between
      // would sit below it and never be pulled. The largest seq received is exact.
      if (r.events.length < 5000) break;
    }
  }

  async function ownerRefresh() {
    if (O.busy) return;
    O.busy = true;
    try {
      const before = O.seq;
      await pull();
      if (O.seq !== before) renderOwner();
      $('#main').classList.remove('stale');
    } catch {
      $('#main').classList.add('stale');
    } finally {
      O.busy = false;
    }
  }

  /** Apply locally now, push in the background, keep a queue so offline still works. */
  function emit(ev, fields) {
    const e = Object.assign({ eid: WorkCore.id('e'), t: Date.now(), by: 'me', ev }, fields);
    WorkCore.reduce(O.state, e);
    O.queue.push(e);
    renderOwner();
    flush();
    return e;
  }

  async function flush() {
    if (O.sending || !O.queue.length) return;
    O.sending = true;
    const batch = O.queue.slice(0, 500);
    try {
      await api('events.push', { events: batch }, O.key);
      O.queue = O.queue.slice(batch.length);
      $('#main').classList.remove('stale');
      // Pull straight back so our own writes get their seq and any interleaved
      // work from the Mac arrives in the same breath.
      await ownerRefresh();
    } catch (e) {
      // eid makes the retry safe: pushing the same batch twice changes nothing.
      $('#main').classList.add('stale');
      setTimeout(() => { O.sending = false; flush(); }, 4000);
      O.sending = false;
      return;
    }
    O.sending = false;
    if (O.queue.length) flush();
  }

  function readRoute() {
    const h = location.hash.replace(/^#\/?/, '');
    if (h.startsWith('p/')) O.route = { name: 'project', id: decodeURIComponent(h.slice(2)) };
    else if (h === 'inbox') O.route = { name: 'inbox', id: null };
    else O.route = { name: 'projects', id: null };
  }
  const goto = h => { location.hash = h; };

  function renderOwner() {
    const main = $('#main');
    main.className = 'owner-main';
    const needs = WorkCore.sel.needsMe(O.state);
    $('#subtitle').textContent = O.queue.length ? `${O.queue.length} waiting to sync` : 'your workspace';

    if (O.route.name === 'project') return renderOwnerProject(main, needs);
    if (O.route.name === 'inbox') return renderOwnerInbox(main, needs);
    return renderOwnerProjects(main, needs);
  }

  function ownerHeader(title, backTo) {
    $('#title').textContent = title;
    $('#panelBtn').hidden = true;
    $('#zoomtools').hidden = true;
    const bar = el('div', 'owner-bar');
    if (backTo !== undefined) {
      const b = el('button', 'linkish', '‹ Projects');
      b.type = 'button';
      b.addEventListener('click', () => goto(backTo));
      bar.appendChild(b);
    }
    return bar;
  }

  function renderOwnerProjects(main, needs) {
    main.innerHTML = '';
    main.appendChild(ownerHeader('Workspace'));

    const inbox = el('button', 'row inbox-row');
    inbox.type = 'button';
    inbox.innerHTML = `<span>Inbox</span><b class="${needs.length ? 'hot' : ''}">${needs.length}</b>`;
    inbox.addEventListener('click', () => goto('#/inbox'));
    main.appendChild(inbox);

    const projects = WorkCore.sel.projects(O.state).filter(p => p.status !== 'done');
    const list = el('div', 'rows');
    for (const p of projects) {
      const prog = WorkCore.sel.progress(O.state, p.id);
      const open = WorkCore.sel.tasks(O.state, { projectId: p.id, open: true });
      const late = open.filter(t => isOverdue(t.due)).length;
      const b = el('button', 'row');
      b.type = 'button';
      b.innerHTML =
        `<span class="row-main"><span class="row-title">${esc(p.name)}</span>` +
        `<span class="row-sub">${prog.done}/${prog.total} done${late ? ` · <em class="late">${late} overdue</em>` : ''}</span></span>` +
        `<span class="row-count">${open.length}</span>`;
      b.addEventListener('click', () => goto('#/p/' + encodeURIComponent(p.id)));
      list.appendChild(b);
    }
    if (!projects.length) list.appendChild(el('p', 'quiet', 'No projects yet.'));
    main.appendChild(list);

    const forget = el('button', 'linkish forget', 'Forget this device');
    forget.type = 'button';
    forget.addEventListener('click', () => {
      store.del('atlas.workspaceKey');
      location.reload();
    });
    main.appendChild(forget);
  }

  function renderOwnerInbox(main, needs) {
    main.innerHTML = '';
    main.appendChild(ownerHeader('Inbox', '#/'));
    const list = el('div', 'threads');
    if (!needs.length) list.appendChild(el('p', 'quiet', 'Nothing is waiting on you.'));
    for (const m of needs) {
      const wrap = el('div', 'thread');
      wrap.appendChild(messageEl(m));
      const p = m.channel && O.state.projects[m.channel];
      const row = el('div', 'owner-bar');
      if (p) {
        const open = el('button', 'linkish', 'Open ' + p.name);
        open.type = 'button';
        open.addEventListener('click', () => goto('#/p/' + encodeURIComponent(p.id)));
        row.appendChild(open);
      }
      const doneB = el('button', 'linkish', 'Mark handled');
      doneB.type = 'button';
      doneB.addEventListener('click', () => emit('msg.put', { id: m.id, patch: { resolved: true } }));
      row.appendChild(doneB);
      wrap.appendChild(row);
      list.appendChild(wrap);
    }
    main.appendChild(list);
  }

  function renderOwnerProject(main, needs) {
    const p = O.state.projects[O.route.id];
    if (!p) { goto('#/'); return; }
    main.innerHTML = '';
    main.appendChild(ownerHeader(p.name, '#/'));

    const tasks = WorkCore.sel.tasks(O.state, { projectId: p.id });
    const waiting = needs.filter(m => (m.channel || 'general') === p.id);
    if (waiting.length) {
      const box = el('div', 'banner warn');
      box.innerHTML = `<b>${waiting.length} waiting on you</b><span>${esc(waiting.map(m => speaker(m.by).name).join(', '))}</span>`;
      main.appendChild(box);
    }

    // Quick-add first: the whole point is adding a task in one step.
    const add = el('form', 'quickadd');
    add.innerHTML = `<input type="text" placeholder="Add a task…" aria-label="Add a task" maxlength="500">` +
      `<button type="submit" class="go">Add</button>`;
    add.addEventListener('submit', e => {
      e.preventDefault();
      const input = add.querySelector('input');
      const v = input.value.trim();
      if (!v) return;
      input.value = '';
      emit('task.put', { id: WorkCore.id('t'), patch: { title: v, projectId: p.id, status: 'todo', assignee: 'me', created: Date.now() } });
    });
    main.appendChild(add);

    for (const g of groupTasks(tasks)) {
      if (!g.tasks.length) continue;
      const sec = el('section', 'tgroup');
      sec.innerHTML = `<h2>${esc(g.label)} <span>${g.tasks.length}</span></h2>`;
      const ul = el('ul', 'tasks');
      for (const t of g.tasks) ul.appendChild(ownerTaskRow(t));
      sec.appendChild(ul);
      main.appendChild(sec);
    }
    if (!tasks.length) main.appendChild(el('p', 'quiet', 'No tasks yet.'));

    const board = el('section', 'tgroup');
    board.innerHTML = '<h2>Message board</h2>';
    const msgs = WorkCore.sel.messages(O.state, p.id);
    const roots = msgs.filter(m => !m.replyTo);
    const list = el('div', 'threads');
    if (!roots.length) list.appendChild(el('p', 'quiet', 'Nothing here yet.'));
    for (const m of roots) {
      const wrap = el('div', 'thread');
      wrap.appendChild(messageEl(m));
      for (const r of msgs.filter(x => x.replyTo === m.id)) wrap.appendChild(messageEl(r, true));
      const reply = el('button', 'linkish', 'Reply');
      reply.type = 'button';
      reply.addEventListener('click', () => {
        const ta = board.querySelector('textarea');
        ta.dataset.replyTo = m.id;
        ta.placeholder = 'Replying to ' + speaker(m.by).name + '…';
        ta.focus();
      });
      wrap.appendChild(reply);
      list.appendChild(wrap);
    }
    board.appendChild(list);

    const form = el('form', 'composer');
    form.innerHTML = `<textarea rows="2" maxlength="4000" placeholder="Write to this project…" aria-label="Write to this project"></textarea>` +
      `<div class="composer-row"><span class="who">as Rohit</span><button type="submit" class="go">Send</button></div>`;
    form.addEventListener('submit', e => {
      e.preventDefault();
      const ta = form.querySelector('textarea');
      const v = ta.value.trim();
      if (!v) return;
      const replyTo = ta.dataset.replyTo || null;
      ta.value = '';
      ta.dataset.replyTo = '';
      ta.placeholder = 'Write to this project…';
      emit('msg.put', {
        id: WorkCore.id('m'),
        patch: { channel: p.id, by: 'me', text: v, kind: 'note', replyTo, created: Date.now() },
      });
    });
    board.appendChild(form);
    main.appendChild(board);
  }

  function ownerTaskRow(t) {
    const li = el('li', 'task' + (t.status === 'done' ? ' is-done' : ''));
    const head = el('div', 'task-head');

    const sel = el('select', 'status');
    sel.setAttribute('aria-label', `Status of ${t.title}`);
    for (const s of STATUSES) {
      const o = el('option', null, STATUS_LABEL[s]);
      o.value = s;
      if (s === t.status) o.selected = true;
      sel.appendChild(o);
    }
    sel.addEventListener('change', () => emit('task.put', { id: t.id, patch: { status: sel.value } }));
    head.appendChild(sel);

    const body = el('div', 'task-body');
    const title = el('button', 'task-title as-button', t.title || 'Untitled');
    title.type = 'button';
    title.setAttribute('aria-expanded', 'false');
    body.appendChild(title);

    const chips = el('div', 'chips');
    if (t.assignee && t.assignee !== 'me') chips.appendChild(el('span', 'chip', speaker(t.assignee).name));
    if (t.due) {
      const late = t.status !== 'done' && isOverdue(t.due);
      chips.appendChild(el('span', 'chip due' + (late ? ' late' : ''), (late ? 'Overdue · ' : '') + dayLabel(t.due)));
    }
    if (chips.children.length) body.appendChild(chips);
    head.appendChild(body);
    li.appendChild(head);

    // Tap the title for the details; keeps the row to one line on a phone.
    const detail = el('div', 'task-detail');
    detail.hidden = true;
    detail.innerHTML =
      `<label>Title<input type="text" data-f="title" value="${esc(t.title || '')}" maxlength="500"></label>` +
      `<label>Assignee<input type="text" data-f="assignee" value="${esc(t.assignee || 'me')}" maxlength="60"></label>` +
      `<label>Due<input type="date" data-f="due" value="${esc(t.due || '')}"></label>` +
      `<div class="owner-bar"><button type="button" class="linkish bad" data-del>Delete task</button></div>`;
    for (const input of detail.querySelectorAll('input')) {
      input.addEventListener('change', () => {
        const v = input.value.trim();
        emit('task.put', { id: t.id, patch: { [input.dataset.f]: v || null } });
      });
    }
    detail.querySelector('[data-del]').addEventListener('click', () => emit('task.del', { id: t.id }));
    title.addEventListener('click', () => {
      detail.hidden = !detail.hidden;
      title.setAttribute('aria-expanded', String(!detail.hidden));
    });
    li.appendChild(detail);
    return li;
  }

  // ================================================================ boot

  const AtlasViewer = {
    esc, safeLink, renderMarkdown, mdInline, mediaUrl, sanitizeBoardHTML,
    Cam, cardAt, threadComments, countByAnchor, speaker, groupTasks,
    dayLabel, isOverdue, ago, api, S, O,
  };
  window.AtlasViewer = AtlasViewer;

  function boot() {
    const params = new URLSearchParams(location.search);
    if (params.has('me')) return ownerBoot();
    const token = (params.get('s') || '').trim();
    if (!token) {
      return fullPage('Nothing to show',
        'A share link looks like …/atlas-share/?s=<token>. Ask whoever sent it for the whole thing.');
    }
    if (!/^[A-Za-z0-9_-]{22,64}$/.test(token)) return gone();
    shareBoot(token);
  }

  // In Node, under the test suite, there is no document: the pure helpers above
  // are all that gets used, and nothing here runs.
  if (typeof document !== 'undefined' && document.getElementById('main')) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
    else boot();
  }
})();

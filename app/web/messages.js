/* Atlas — the message board.
 *
 * One place where Rohit, his agents (on whichever device) and the people he works
 * with talk. Channels are `general` plus one per project, so a project's thread is
 * the project's channel and nothing has to be filed anywhere.
 *
 * Two things live here:
 *
 *   Messages.thread(el, { channel, compact }) -> { unmount() }
 *       a whole board — feed and composer — mounted into any element. The Inbox
 *       uses it, and so does the project page, at ~360px wide.
 *
 *   the `inbox` screen
 *       channels down the left, that channel's thread on the right.
 *
 * The feed is patched, never rebuilt: an agent posting while you are half way
 * through a sentence must not cost you the sentence, the caret, or the reply box
 * you had open. Every node is keyed, carries a signature of what it was drawn
 * from, and is left alone when that signature has not changed. The composer and
 * the open reply editor live outside the reconciled list entirely, so nothing the
 * feed does can touch them.
 *
 * Text is escaped first and formatted second — always that way round. There is no
 * Markdown engine: links, `code` and ``` blocks, and that is the lot.
 */

(function () {
  'use strict';

  const PAGE = 200;               // messages rendered at once; older on demand
  const GROUP_GAP = 10 * 60000;   // consecutive messages by one author collapse within this
  const ONLINE = 180000;          // a ping this fresh means the device is up
  const REPLIES_SHOWN = 3;
  const NARROW = 430;             // below this the board lays itself out as a column

  const esc = s => UI.esc(s);

  // ---------------------------------------------------------------- people
  //
  // `by` is 'me', an agent ('codex@rog'), or a collaborator ('@Priya'). That one
  // string is the whole identity model, and these read it.

  const isCollab = n => typeof n === 'string' && n.charAt(0) === '@';
  const kindOf = n => (n === 'me' ? 'me' : isCollab(n) ? 'person' : 'agent');
  const device = n => { const i = String(n || '').indexOf('@'); return i > 0 ? n.slice(i + 1) : ''; };
  const base = n => { const i = String(n || '').indexOf('@'); return i > 0 ? n.slice(0, i) : String(n || ''); };

  function shown(name) {
    if (name === 'me') return 'Rohit';
    if (isCollab(name)) return name.slice(1);
    return base(name);
  }

  function initials(name) {
    if (name === 'me') return 'R';
    const parts = String(isCollab(name) ? name.slice(1) : base(name)).split(/[^A-Za-z0-9]+/).filter(Boolean);
    if (!parts.length) return '?';
    if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
    return (parts[0][0] + parts[1][0]).toUpperCase();
  }

  /** Everyone the workspace has ever seen: the agents that pinged, plus every
   *  name that has written or been written to. */
  function people(state) {
    const st = state || Work.state;
    const now = Date.now();
    const out = new Map();
    const add = name => {
      if (!name || typeof name !== 'string' || out.has(name)) return;
      out.set(name, { name, kind: kindOf(name), doing: '', t: 0, runner: false, online: false });
    };
    add('me');
    for (const a of Object.values(st.agents || {})) {
      out.set(a.agent, {
        name: a.agent, kind: 'agent', doing: a.doing || '', t: a.t || 0,
        runner: !!a.runner, online: now - (a.t || 0) < ONLINE,
      });
    }
    for (const m of Object.values(st.messages || {})) { add(m.by); add(m.to); }
    for (const t of Object.values(st.tasks || {})) add(t.assignee);
    const rank = p => (p.kind === 'agent' ? 0 : p.kind === 'person' ? 1 : 2);
    return [...out.values()].sort((a, b) =>
      rank(a) - rank(b) || (b.online - a.online) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  }

  /** '@codex' should find 'codex@rog', and '@rohit' should find Rohit. */
  function resolvePerson(token, list) {
    if (!token) return '';
    const t = token.toLowerCase();
    if (t === 'me' || t === 'rohit') return 'me';
    const all = list || people();
    return (all.find(p => p.name.toLowerCase() === t)
         || all.find(p => isCollab(p.name) && p.name.slice(1).toLowerCase() === t)
         || all.find(p => p.kind === 'agent' && base(p.name).toLowerCase() === t)
         || all.find(p => p.name.toLowerCase().startsWith(t))
         || {}).name || '';
  }

  const MENTION = /(^|\s)@([A-Za-z0-9._@+-]+)/;

  // ---------------------------------------------------------------- text
  //
  // Escape the whole string, then decorate what is left. Nothing user-written
  // reaches innerHTML without going through UI.esc first, so a message whose text
  // is `<img onerror=…>` is a message that says `<img onerror=…>`.

  const FMT = /```(?:([a-zA-Z0-9+#._-]*)\n)?([\s\S]*?)```|`([^`\n]+)`|(https?:\/\/[^\s<]+)/g;

  const unent = s => String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&amp;/g, '&');

  /** A URL inside prose picks up the sentence's punctuation. Give it back. */
  function linkify(matched) {
    let url = matched, tail = '';
    for (;;) {
      const m = /(&quot;|&gt;|&lt;|&amp;|[.,;:!?)\]}'])$/.exec(url);
      if (!m) break;
      tail = m[1] + tail;
      url = url.slice(0, url.length - m[1].length);
    }
    if (!/^https?:\/\/\S/.test(unent(url))) return matched;
    const label = url.length > 62 ? url.slice(0, 59) + '…' : url;
    return `<a class="mlink" href="${url}" data-url="${esc(unent(url))}">${label}</a>` + tail;
  }

  function format(text) {
    const t = esc(text == null ? '' : String(text));
    let out = '', last = 0, m;
    FMT.lastIndex = 0;
    while ((m = FMT.exec(t))) {
      out += t.slice(last, m.index);
      last = FMT.lastIndex;
      if (m[2] !== undefined) out += '<pre class="mcode"><code>' + m[2].replace(/\n+$/, '') + '</code></pre>';
      else if (m[3] !== undefined) out += '<code class="mtick">' + m[3] + '</code>';
      else out += linkify(m[4]);
    }
    out += t.slice(last);
    // A fenced block is its own box; the newlines that fenced it are not text.
    return out.replace(/\n+(<pre)/g, '$1').replace(/(<\/pre>)\n+/g, '$1');
  }

  // ---------------------------------------------------------------- time

  function dayKey(t) {
    const d = new Date(t || 0), p = n => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  /* Clocks differ across devices, so `created` alone is not a total order. The id
     carries the writer's timestamp and six random characters and breaks the tie
     the same way everywhere. */
  const byTime = (a, b) =>
    (a.created || 0) - (b.created || 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  // ---------------------------------------------------------------- unread
  //
  // `UI.settings` is the object app.js read out of settings.json and still holds,
  // so writing into it and handing the whole thing back is the way settings are
  // persisted here. Batched, because reading a channel is a keystroke-frequency
  // event.

  let saveTimer = null;
  function settings() {
    if (!UI.settings) UI.settings = {};
    if (!UI.settings.lastRead) UI.settings.lastRead = {};
    return UI.settings;
  }
  function saveSettings() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      saveTimer = null;
      try { Store.writeSettings(UI.settings); } catch (e) { Store.log('messages: settings ' + e); }
    }, 500);
  }
  function flushSettings() {
    if (!saveTimer) return;
    clearTimeout(saveTimer); saveTimer = null;
    try { Store.writeSettings(UI.settings); } catch (e) { Store.log('messages: settings ' + e); }
  }

  const channelOf = m => m.channel || 'general';

  /** Messages in a channel since it was last read, mine excluded — I have read
   *  what I wrote. This is the only definition of unread in the app. */
  function unread(channel, state) {
    const st = state || Work.state;
    const at = settings().lastRead[channel] || 0;
    let n = 0;
    for (const m of Object.values(st.messages || {})) {
      if (channelOf(m) !== channel) continue;
      if (m.by !== 'me' && (m.created || 0) > at) n++;
    }
    return n;
  }

  /** Unresolved questions in a channel that are waiting on Rohit. */
  function needsIn(channel, state) {
    const st = state || Work.state;
    return Object.values(st.messages || {})
      .filter(m => channelOf(m) === channel && m.needsReply && !m.resolved && m.by !== 'me').length;
  }

  function markRead(channel, state) {
    if (!channel) return false;
    const st = state || Work.state;
    let newest = 0;
    for (const m of Object.values(st.messages || {})) {
      if (channelOf(m) === channel && (m.created || 0) > newest) newest = m.created || 0;
    }
    const s = settings();
    if (!newest || (s.lastRead[channel] || 0) >= newest) return false;
    s.lastRead[channel] = newest;
    saveSettings();
    return true;
  }

  // ================================================================ the thread

  function Thread(host, opts) {
    this.host = host;
    this.channel = opts.channel || 'general';
    this.view = opts.view || null;          // { kind:'needs'|'all'|'agent', agent? }
    this.compact = !!opts.compact;
    this.limit = PAGE;
    this.tail = 0;
    this.older = 0;
    this.newer = 0;
    this.openReply = null;
    this.replyEl = null;
    this.expanded = new Set();
    this.nodes = new Map();
    this.to = '';
    this.toOffFor = null;
    this.needsReply = false;
    this.pick = null;                       // the @ picker, when it is open
    this.dead = false;
    this.build();
    this.off = Work.on(() => this.onWork());
    this.tick = setInterval(() => this.ages(), 60000);
    this.draw(true);
    markRead(this.readChannel(), Work.state);
  }

  Thread.prototype.readChannel = function () { return this.view ? null : this.channel; };

  /** Where a reply or a new message goes. Cross-channel views post to general. */
  Thread.prototype.postChannel = function () {
    if (!this.view) return this.channel;
    return 'general';
  };

  Thread.prototype.canPost = function () {
    return !(this.view && this.view.kind === 'needs');
  };

  // ---------------------------------------------------------------- building

  Thread.prototype.build = function () {
    const host = this.host;
    host.innerHTML = '';
    const box = UI.h(`
      <div class="mbd${this.compact ? ' compact' : ''}">
        <div class="mfeed">
          <div class="mearlier" hidden><button class="b sm ghost" data-act="earlier">Load earlier</button></div>
          <div class="mlist"></div>
          <div class="mearlier mnewer" hidden><button class="b sm ghost" data-act="newer">Jump to the latest</button></div>
        </div>
      </div>`);
    host.appendChild(box);
    this.box = box;
    this.feedEl = box.querySelector('.mfeed');
    this.listEl = box.querySelector('.mlist');
    this.earlierEl = box.querySelector('.mearlier');
    this.newerEl = box.querySelector('.mnewer');

    this.onClick = e => this.click(e);
    box.addEventListener('click', this.onClick);
    this.onScroll = () => {
      const f = this.feedEl;
      if (!f) return;
      if (f.scrollTop < 48) this.loadEarlier();
      else if (this.newer && f.scrollHeight - f.scrollTop - f.clientHeight < 48) this.loadNewer();
    };
    this.feedEl.addEventListener('scroll', this.onScroll, { passive: true });

    if (this.canPost()) this.buildComposer();

    // 360px in a project column and full width in the Inbox are the same board.
    if (window.ResizeObserver) {
      this.ro = new ResizeObserver(() => {
        if (!this.box) return;
        this.box.classList.toggle('narrow', this.box.clientWidth < NARROW);
      });
      this.ro.observe(box);
    }
    box.classList.toggle('narrow', box.clientWidth < NARROW);
  };

  Thread.prototype.buildComposer = function () {
    const name = this.channelName();
    const comp = UI.h(`
      <form class="mcomp" autocomplete="off">
        <div class="mcto" hidden>
          <span class="mctol">To</span>
          <span class="mctoname"></span>
          <button type="button" class="b ico sm mctox" title="Not addressed to anyone">×</button>
          <label class="mneeds"><input type="checkbox" class="mneedsbox"><span>needs reply</span></label>
        </div>
        <div class="mcrow">
          <textarea class="inp mcin" rows="1" spellcheck="true"
                    placeholder="Message ${esc(name)}…"></textarea>
          <button type="submit" class="b primary sm msend">Send</button>
        </div>
        <div class="mchint"><kbd>↩</kbd> send<span class="msep">·</span><kbd>⇧↩</kbd> newline<span class="msep">·</span><kbd>@</kbd> someone</div>
        <div class="mpick" hidden></div>
      </form>`);
    this.box.appendChild(comp);
    this.compEl = comp;
    this.inEl = comp.querySelector('.mcin');
    this.toEl = comp.querySelector('.mcto');
    this.toNameEl = comp.querySelector('.mctoname');
    this.needsBox = comp.querySelector('.mneedsbox');
    this.pickEl = comp.querySelector('.mpick');

    comp.addEventListener('submit', e => { e.preventDefault(); this.send(); });
    comp.querySelector('.mctox').addEventListener('click', () => {
      this.toOffFor = this.mentionToken(this.inEl.value);
      this.to = ''; this.needsReply = false;
      this.paintTo(); this.inEl.focus();
    });
    this.needsBox.addEventListener('change', () => { this.needsReply = this.needsBox.checked; });

    this.inEl.addEventListener('input', () => { this.grow(); this.afterType(); });
    this.inEl.addEventListener('keydown', e => this.composerKey(e));
    this.inEl.addEventListener('blur', () => setTimeout(() => this.closePick(), 120));
    this.grow();
  };

  Thread.prototype.channelName = function () {
    if (this.view) {
      if (this.view.kind === 'needs') return 'Needs you';
      if (this.view.kind === 'all') return 'everything';
      return shown(this.view.agent);
    }
    if (this.channel === 'general') return '#general';
    const p = Work.state.projects[this.channel];
    return p ? '#' + p.name : '#' + this.channel;
  };

  Thread.prototype.grow = function () {
    const ta = this.inEl;
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight, 190) + 'px';
  };

  // ---------------------------------------------------------------- the model

  Thread.prototype.pool = function (st) {
    const all = Object.values(st.messages || {});
    let list;
    if (this.view && this.view.kind === 'needs') {
      list = all.filter(m => m.needsReply && !m.resolved && m.by !== 'me');
    } else if (this.view && this.view.kind === 'agent') {
      const a = this.view.agent;
      list = all.filter(m => m.by === a || m.to === a);
    } else if (this.view && this.view.kind === 'all') {
      list = all;
    } else {
      const c = this.channel;
      list = all.filter(m => channelOf(m) === c);
    }
    return list.sort(byTime);
  };

  /** The linear list of things to draw: day headers, messages, "n more", and the
   *  reply editor wherever it is open. Each carries a key and a signature. */
  Thread.prototype.items = function () {
    const st = Work.state;
    const pool = this.pool(st);
    /* The window is `limit` messages ending `tail` short of the newest. Normally
       tail is 0 and this is simply the end of the channel; revealing something
       from last month moves the window there rather than rendering everything
       in between. */
    const end = Math.max(1, pool.length - this.tail);
    const from = Math.max(0, end - this.limit);
    const win = pool.slice(from, end);
    this.older = from;
    this.newer = pool.length - end;

    const inWin = new Set(win.map(m => m.id));
    const kids = new Map();
    const roots = [];

    if (this.view) {
      for (const m of win) roots.push(m);          // cross-channel views stay flat
    } else {
      for (const m of win) {
        // Walk up to the first ancestor that is on screen; a reply whose parent
        // scrolled out of the window becomes a root of its own.
        let p = m.replyTo, hops = 0, root = null;
        while (p && hops++ < 12) {
          if (inWin.has(p)) { root = p; break; }
          const up = st.messages[p];
          if (!up) break;
          p = up.replyTo;
        }
        if (root && root !== m.id) {
          if (!kids.has(root)) kids.set(root, []);
          kids.get(root).push(m);
        } else roots.push(m);
      }
      for (const arr of kids.values()) arr.sort(byTime);
    }

    const out = [];
    let day = '', prev = null;
    for (const m of roots) {
      const d = dayKey(m.created);
      let fresh = false;
      if (d !== day) {
        day = d; fresh = true; prev = null;
        out.push({ key: 'day:' + d, kind: 'day', sig: 'day:' + d, label: UI.day(d) || d });
      }
      const cont = !fresh && !!prev && prev.by === m.by && (m.created - prev.created) < GROUP_GAP
                   && !prev.needsReply && !m.needsReply;
      out.push(this.msgItem(m, 0, cont));
      prev = m;
      if (this.openReply === m.id) out.push({ key: 'reply:' + m.id, kind: 'reply', sig: 'reply' });

      const ks = kids.get(m.id);
      if (ks && ks.length) {
        let list = ks;
        if (ks.length > REPLIES_SHOWN && !this.expanded.has(m.id)) {
          const n = ks.length - REPLIES_SHOWN;
          out.push({ key: 'more:' + m.id, kind: 'more', sig: 'more:' + n, id: m.id, n });
          list = ks.slice(-REPLIES_SHOWN);
        }
        let kprev = null;
        for (const k of list) {
          const kcont = !!kprev && kprev.by === k.by && (k.created - kprev.created) < GROUP_GAP
                        && !kprev.needsReply && !k.needsReply;
          out.push(this.msgItem(k, 1, kcont));
          kprev = k;
          if (this.openReply === k.id) out.push({ key: 'reply:' + k.id, kind: 'reply', sig: 'reply' });
        }
        prev = null;             // a reply block breaks the author run above it
      }
    }
    if (!out.length) out.push({ key: 'empty', kind: 'empty', sig: 'empty:' + this.emptyText().join('|') });
    return out;
  };

  Thread.prototype.emptyText = function () {
    const v = this.view && this.view.kind;
    if (v === 'needs') return ['Nothing is waiting on you', 'Questions your agents flag for a reply land here.'];
    if (v === 'agent') return ['Nothing from ' + shown(this.view.agent) + ' yet',
                              'Messages it writes, and messages addressed to it, show up here.'];
    if (v === 'all') return ['No messages yet', 'The board is where you, your agents and your collaborators talk.'];
    return ['No messages in ' + this.channelName(), 'Say something. Agents read this channel and can answer in it.'];
  };

  Thread.prototype.msgItem = function (m, depth, cont) {
    const task = m.taskId ? Work.state.tasks[m.taskId] : null;
    const sig = [
      m.updated || 0, m.created || 0, m.text || '', m.kind || '', m.by || '', m.to || '',
      m.needsReply ? 1 : 0, m.resolved ? 1 : 0, m.taskId || '', task ? task.title : '',
      channelOf(m), depth, cont ? 1 : 0, this.view ? 1 : 0,
    ].join('');
    return { key: m.id, kind: 'msg', sig, m, depth, cont };
  };

  // ---------------------------------------------------------------- drawing

  Thread.prototype.atBottom = function () {
    const f = this.feedEl;
    return f.scrollHeight - f.scrollTop - f.clientHeight < 30;
  };

  Thread.prototype.draw = function (force) {
    if (this.dead) return;
    const f = this.feedEl;
    // Sticking means "keep showing the newest". When the window is parked in
    // history there is no newest on screen to keep showing.
    const stick = (force || this.atBottom()) && !this.tail;
    const wasH = f.scrollHeight, wasTop = f.scrollTop;

    this.reconcile(this.items());

    this.earlierEl.hidden = !this.older;
    this.newerEl.hidden = !this.newer;
    if (stick) this.stick();
    else if (this.grew) f.scrollTop = wasTop + (f.scrollHeight - wasH);
    this.grew = false;
  };

  /* Messages off screen are not laid out (content-visibility), so scrollHeight
     is partly an estimate and one write lands near the bottom rather than on it.
     Landing near it is what makes the real sizes down there get computed, so the
     second write is exact. A frame callback would be the natural place for it,
     but a window that is not painting never gets one. */
  Thread.prototype.stick = function () {
    const f = this.feedEl;
    if (!f) return;
    f.scrollTop = f.scrollHeight;
    clearTimeout(this.stickT);
    this.stickT = setTimeout(() => {
      if (this.dead || !this.feedEl) return;
      const g = this.feedEl;
      if (g.scrollHeight - g.scrollTop - g.clientHeight > 1) g.scrollTop = g.scrollHeight;
    }, 0);
  };

  Thread.prototype.reconcile = function (list) {
    const parent = this.listEl;
    const seen = new Set();
    let cur = parent.firstChild;

    for (const it of list) {
      seen.add(it.key);
      let node = this.nodes.get(it.key);
      if (node && node.parentNode !== parent) { this.nodes.delete(it.key); node = null; }
      // The reply editor is never rebuilt: it holds a caret and half a sentence.
      if (node && it.kind !== 'reply' && node.dataset.sig !== it.sig) {
        if (cur === node) cur = node.nextSibling;
        parent.removeChild(node);
        this.nodes.delete(it.key);
        node = null;
      }
      if (!node) { node = this.make(it); this.nodes.set(it.key, node); }
      if (cur === node) cur = node.nextSibling;
      else parent.insertBefore(node, cur);
    }

    for (const [k, n] of [...this.nodes]) {
      if (seen.has(k)) continue;
      if (n.parentNode === parent) parent.removeChild(n);
      this.nodes.delete(k);
    }
  };

  Thread.prototype.make = function (it) {
    if (it.kind === 'day') {
      const el = UI.h(`<div class="mday"><span>${esc(it.label)}</span></div>`);
      el.dataset.sig = it.sig;
      return el;
    }
    if (it.kind === 'more') {
      const el = UI.h(`<button class="mmore" data-act="expand" data-id="${esc(it.id)}">${
        it.n} more repl${it.n === 1 ? 'y' : 'ies'}</button>`);
      el.dataset.sig = it.sig;
      return el;
    }
    if (it.kind === 'empty') {
      const [head, line] = this.emptyText();
      const el = UI.h(`<div class="empty small"><b>${esc(head)}</b><p>${esc(line)}</p></div>`);
      el.dataset.sig = it.sig;
      return el;
    }
    if (it.kind === 'reply') {
      if (!this.replyEl) this.makeReply(this.openReply);
      return this.replyEl;
    }
    const el = UI.h(this.msgHTML(it));
    el.dataset.sig = it.sig;
    return el;
  };

  Thread.prototype.msgHTML = function (it) {
    const m = it.m;
    const st = Work.state;
    const who = kindOf(m.by);
    const dev = who === 'agent' ? device(m.by) : '';
    const task = m.taskId ? st.tasks[m.taskId] : null;
    const chan = channelOf(m);
    const proj = chan !== 'general' ? st.projects[chan] : null;
    const kindBadge = ['question', 'result', 'status'].includes(m.kind) ? m.kind : '';
    const open = m.needsReply && !m.resolved;

    const head = it.cont ? '' : `
      <div class="mhead">
        <span class="who ${who}" title="${esc(m.by)}"><i>${esc(initials(m.by))}</i><b>${esc(shown(m.by))}</b></span>
        ${who === 'agent' ? `<span class="mtag">agent</span>` : ''}
        ${dev ? `<span class="mdev" title="device">${esc(dev)}</span>` : ''}
        ${who === 'person' ? `<span class="mtag guest">guest</span>` : ''}
        ${kindBadge ? `<span class="pill mkind ${kindBadge}">${kindBadge}</span>` : ''}
        ${m.to ? `<span class="mto">→ ${esc(shown(m.to))}</span>` : ''}
        <time class="mage" data-t="${m.created || 0}">${esc(UI.ago(m.created))}</time>
      </div>`;

    return `
      <article class="mmsg${it.cont ? ' cont' : ''}${it.depth ? ' sub' : ''}${open ? ' needs' : ''}${
        m.resolved ? ' resolved' : ''}" data-mid="${esc(m.id)}" data-kind="${esc(m.kind || 'note')}">
        ${head}
        <div class="mbody">
          <div class="mtext">${format(m.text)}</div>
          <div class="mfoot">
            ${it.cont ? `<time class="mage mtiny" data-t="${m.created || 0}">${esc(UI.ago(m.created))}</time>` : ''}
            ${this.view && proj ? `<button class="pill soft mchan" data-act="channel" data-id="${esc(chan)}">#${esc(proj.name)}</button>` : ''}
            ${this.view && chan === 'general' ? `<button class="pill soft mchan" data-act="channel" data-id="general">#general</button>` : ''}
            ${task ? `<button class="pill mtask" data-act="task" data-id="${esc(task.id)}" title="${esc(task.title)}">☑ ${
              esc(task.title.length > 42 ? task.title.slice(0, 40) + '…' : task.title)}</button>` : ''}
            ${m.resolved ? `<span class="pill done">resolved</span>` : ''}
          </div>
        </div>
        <div class="macts">
          ${this.canPost() || this.view ? `<button class="b ghost sm" data-act="reply" data-id="${esc(m.id)}">Reply</button>` : ''}
          ${open ? `<button class="b ghost sm" data-act="resolve" data-id="${esc(m.id)}">Resolve</button>` : ''}
          ${m.resolved ? `<button class="b ghost sm" data-act="reopen" data-id="${esc(m.id)}">Reopen</button>` : ''}
          <button class="b ghost sm" data-act="copy" data-id="${esc(m.id)}">Copy</button>
          <button class="b ico sm" data-act="menu" data-id="${esc(m.id)}" title="More">⋯</button>
        </div>
      </article>`;
  };

  /** Ages go stale where they sit. Rewriting the text of one element does not
   *  disturb anything around it, so this is a tick, not a redraw. */
  Thread.prototype.ages = function () {
    if (this.dead || !this.listEl) return;
    for (const t of this.listEl.querySelectorAll('.mage')) {
      const at = +t.dataset.t || 0;
      const s = UI.ago(at);
      if (t.textContent !== s) t.textContent = s;
    }
  };

  // ---------------------------------------------------------------- reply box

  Thread.prototype.makeReply = function (id) {
    const m = Work.state.messages[id];
    const el = UI.h(`
      <form class="mreply" autocomplete="off">
        <div class="mreplyto">Replying to ${esc(shown(m ? m.by : ''))}${
          m && m.needsReply && !m.resolved ? ' <span class="pill accent">resolves it</span>' : ''}</div>
        <textarea class="inp mrin" rows="1" placeholder="Reply…"></textarea>
        <div class="mreplyacts">
          <button type="button" class="b sm ghost" data-act="cancelreply">Cancel</button>
          <button type="submit" class="b primary sm">Reply</button>
        </div>
      </form>`);
    el.dataset.sig = 'reply';
    const ta = el.querySelector('.mrin');
    el.addEventListener('submit', e => { e.preventDefault(); this.sendReply(); });
    ta.addEventListener('input', () => {
      ta.style.height = 'auto';
      ta.style.height = Math.min(ta.scrollHeight, 160) + 'px';
    });
    ta.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.preventDefault(); this.closeReply(); }
      else if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); this.sendReply(); }
    });
    this.replyEl = el;
    this.nodes.set('reply:' + id, el);
    return el;
  };

  Thread.prototype.openReplyFor = function (id) {
    if (this.openReply === id) { this.focusReply(); return; }
    this.closeReply(true);
    this.openReply = id;
    this.makeReply(id);
    this.draw();
    this.focusReply();
  };

  Thread.prototype.focusReply = function () {
    const ta = this.replyEl && this.replyEl.querySelector('.mrin');
    if (ta) { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }
  };

  Thread.prototype.closeReply = function (quiet) {
    if (!this.openReply) return;
    this.nodes.delete('reply:' + this.openReply);
    if (this.replyEl && this.replyEl.parentNode) this.replyEl.parentNode.removeChild(this.replyEl);
    this.replyEl = null;
    this.openReply = null;
    if (!quiet) this.draw();
  };

  Thread.prototype.sendReply = function () {
    const id = this.openReply;
    const ta = this.replyEl && this.replyEl.querySelector('.mrin');
    if (!id || !ta) return;
    const text = ta.value.trim();
    if (!text) { this.closeReply(); return; }
    const parent = Work.state.messages[id];
    if (!parent) { this.closeReply(); return; }

    const patch = { channel: channelOf(parent), text, kind: 'note', replyTo: id };
    if (parent.by !== 'me') patch.to = parent.by;
    Work.put('msg', null, patch);
    // Answering a question is answering it. Nothing should have to be ticked.
    if (parent.needsReply && !parent.resolved) Work.put('msg', id, { resolved: true });
    this.closeReply(true);
    this.draw(true);
  };

  // ---------------------------------------------------------------- composer

  Thread.prototype.mentionToken = function (text) {
    const m = MENTION.exec(String(text || ''));
    return m ? m[2] : null;
  };

  Thread.prototype.afterType = function () {
    const text = this.inEl.value;
    const token = this.mentionToken(text);
    // The first mention decides who this is for. A message can name three people
    // and still only be asking one of them.
    this.to = (token && token !== this.toOffFor) ? resolvePerson(token, people()) : '';
    if (!token) this.toOffFor = null;
    this.paintTo();
    this.pickCheck();
  };

  Thread.prototype.paintTo = function () {
    if (!this.toEl) return;
    this.toEl.hidden = !this.to;
    if (!this.to) { this.needsReply = false; this.needsBox.checked = false; return; }
    const p = people().find(x => x.name === this.to);
    this.toNameEl.innerHTML =
      `<span class="who ${kindOf(this.to)}"><i>${esc(initials(this.to))}</i><b>${esc(shown(this.to))}</b></span>` +
      (device(this.to) ? `<span class="mdev">${esc(device(this.to))}</span>` : '') +
      (p && p.runner ? '<span class="mtag bolt" title="can be summoned on its device">⚡</span>' : '');
    this.needsBox.checked = this.needsReply;
  };

  /** The picker opens on the `@` you are typing and closes when you leave it. */
  Thread.prototype.pickCheck = function () {
    const ta = this.inEl;
    const upto = ta.value.slice(0, ta.selectionStart);
    const m = /(^|\s)@([A-Za-z0-9._@+-]*)$/.exec(upto);
    if (!m) { this.closePick(); return; }
    this.openPick(m[2], ta.selectionStart - m[2].length - 1);
  };

  Thread.prototype.openPick = function (query, at) {
    const q = String(query || '').toLowerCase();
    const sum = new Set(WorkCore.sel.summonable(Work.state).map(a => a.agent));
    /* Two agents can share a name across devices, so the device is part of what
       is shown. What you typed at the front of a name beats it in the middle. */
    const hit = p => {
      const n = p.name.toLowerCase(), d = shown(p.name).toLowerCase();
      if (!q) return 2;
      if (n.startsWith(q) || d.startsWith(q)) return 2;
      if (n.includes(q) || d.includes(q)) return 1;
      return 0;
    };
    const list = people().map(p => [p, hit(p)]).filter(x => x[1])
      .sort((a, b) => b[1] - a[1]).map(x => x[0]).slice(0, 8);
    if (!list.length) { this.closePick(); return; }
    this.pick = { list, at, i: Math.min(this.pick ? this.pick.i : 0, list.length - 1) };
    this.pickEl.hidden = false;
    this.pickEl.innerHTML = list.map((p, i) => `
      <button type="button" class="mpickitem${i === this.pick.i ? ' on' : ''}" data-i="${i}">
        <span class="who ${p.kind}"><i>${esc(initials(p.name))}</i><b>${esc(shown(p.name))}</b></span>
        ${device(p.name) ? `<span class="mdev">${esc(device(p.name))}</span>` : ''}
        ${p.kind === 'agent' ? `<span class="mpickdot${p.online ? ' on' : ''}"></span>` : ''}
        ${sum.has(p.name) ? '<span class="mtag bolt">⚡</span>' : ''}
        <i class="mpickdoing">${esc(p.doing || (p.kind === 'person' ? 'collaborator' : p.name === 'me' ? 'you' : ''))}</i>
      </button>`).join('');
    this.pickEl.querySelectorAll('[data-i]').forEach(b => {
      b.addEventListener('mousedown', e => {
        e.preventDefault();
        this.choose(+b.dataset.i);
      });
    });
  };

  Thread.prototype.closePick = function () {
    if (!this.pickEl) return;
    this.pick = null;
    this.pickEl.hidden = true;
    this.pickEl.innerHTML = '';
  };

  Thread.prototype.choose = function (i) {
    if (!this.pick) return;
    const p = this.pick.list[i];
    if (!p) return;
    const ta = this.inEl;
    const at = this.pick.at;
    const end = ta.selectionStart;
    const name = p.name === 'me' ? 'Rohit' : isCollab(p.name) ? p.name.slice(1) : p.name;
    const ins = '@' + name + ' ';
    ta.value = ta.value.slice(0, at) + ins + ta.value.slice(end);
    const caret = at + ins.length;
    ta.setSelectionRange(caret, caret);
    this.closePick();
    this.toOffFor = null;
    this.afterType();
    this.grow();
    ta.focus();
  };

  Thread.prototype.composerKey = function (e) {
    if (this.pick) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = this.pick.list.length;
        this.pick.i = (this.pick.i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
        this.openPick(this.pickQuery(), this.pick.at);
        return;
      }
      // ⇧↩ is a newline, always. The picker does not get to take it.
      if ((e.key === 'Enter' && !e.shiftKey) || e.key === 'Tab') { e.preventDefault(); this.choose(this.pick.i); return; }
      if (e.key === 'Escape') { e.preventDefault(); this.closePick(); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.altKey && !e.isComposing) { e.preventDefault(); this.send(); }
  };

  Thread.prototype.pickQuery = function () {
    const ta = this.inEl;
    const m = /(^|\s)@([A-Za-z0-9._@+-]*)$/.exec(ta.value.slice(0, ta.selectionStart));
    return m ? m[2] : '';
  };

  Thread.prototype.send = function () {
    const ta = this.inEl;
    if (!ta) return;
    const text = ta.value.trim();
    if (!text) return;
    const patch = { channel: this.postChannel(), text, kind: 'note' };
    if (this.to) patch.to = this.to;
    if (this.to && this.needsReply) { patch.needsReply = true; patch.kind = 'question'; }
    if (this.view && this.view.kind === 'agent' && !patch.to) patch.to = this.view.agent;
    Work.put('msg', null, patch);
    ta.value = '';
    this.to = ''; this.needsReply = false; this.toOffFor = null;
    this.needsBox.checked = false;
    this.paintTo();
    this.closePick();
    this.grow();
    this.tail = 0;               // saying something puts you back at the end
    this.draw(true);
    ta.focus();
  };

  // ---------------------------------------------------------------- actions

  Thread.prototype.click = function (e) {
    const a = e.target.closest('a.mlink');
    if (a) {
      e.preventDefault();
      // Never window.open: in the shell this page is not allowed to navigate, and
      // a link belongs in the browser the user actually uses.
      Store.openURL(a.dataset.url);
      return;
    }
    const b = e.target.closest('[data-act]');
    if (!b || !this.box.contains(b)) return;
    const id = b.dataset.id;
    const act = b.dataset.act;
    if (act === 'earlier') { e.preventDefault(); this.loadEarlier(true); return; }
    if (act === 'newer') { e.preventDefault(); this.loadNewer(true); return; }
    if (act === 'expand') { this.expanded.add(id); this.draw(); return; }
    if (act === 'cancelreply') { this.closeReply(); return; }
    if (act === 'reply') { this.openReplyFor(id); return; }
    if (act === 'resolve') { Work.put('msg', id, { resolved: true }); return; }
    if (act === 'reopen') { Work.put('msg', id, { resolved: null }); return; }
    if (act === 'copy') {
      const m = Work.state.messages[id];
      if (m) { Store.clipboard(m.text || ''); UI.toast('Copied'); }
      return;
    }
    if (act === 'task') { this.openTask(id); return; }
    if (act === 'channel') { UI.go('inbox', { channel: id }); return; }
    if (act === 'menu') { this.menu(b, id); return; }
  };

  Thread.prototype.openTask = function (taskId) {
    const t = Work.state.tasks[taskId];
    if (!t) { UI.toast('That task is gone'); return; }
    if (t.projectId && Work.state.projects[t.projectId]) UI.go('project', { id: t.projectId });
    else UI.go('tasks', { task: t.id });
  };

  Thread.prototype.menu = function (anchor, id) {
    const m = Work.state.messages[id];
    if (!m) return;
    const items = [];
    if (m.taskId && Work.state.tasks[m.taskId]) {
      items.push({ label: 'Open task', run: () => this.openTask(m.taskId) });
    } else {
      items.push({ label: 'Make a task', run: () => this.makeTask(m) });
    }
    items.push({ label: 'Copy text', run: () => { Store.clipboard(m.text || ''); UI.toast('Copied'); } });
    items.push({ label: 'Copy id', hint: m.id, run: () => { Store.clipboard(m.id); UI.toast('Copied'); } });
    if (m.resolved) items.push({ label: 'Reopen', run: () => Work.put('msg', m.id, { resolved: null }) });
    else if (m.needsReply) items.push({ label: 'Resolve', run: () => Work.put('msg', m.id, { resolved: true }) });
    if (m.by === 'me') {
      items.push({ sep: true });
      items.push({ label: 'Delete', danger: true, run: async () => {
        if (!(await UI.confirm('Delete this message?', { ok: 'Delete', danger: true }))) return;
        Work.del('msg', m.id);
      } });
    }
    UI.menu(anchor, items);
  };

  Thread.prototype.makeTask = function (m) {
    const first = String(m.text || '').split('\n').map(s => s.trim()).find(Boolean) || 'From a message';
    const patch = { title: first.slice(0, 140), status: 'todo', assignee: 'me' };
    const chan = channelOf(m);
    if (chan !== 'general' && Work.state.projects[chan]) patch.projectId = chan;
    const id = Work.put('task', null, patch);
    Work.put('msg', m.id, { taskId: id });
    UI.toast('Task added', { action: { label: 'Open', run: () => this.openTask(id) } });
  };

  Thread.prototype.loadEarlier = function (always) {
    if (!this.older) return;
    if (!always && this.loading) return;
    this.loading = true;
    this.limit += PAGE;
    this.grew = true;
    this.draw();
    setTimeout(() => { this.loading = false; }, 60);
  };

  /** Coming back down out of history. */
  Thread.prototype.loadNewer = function (all) {
    if (!this.newer) return;
    if (all || this.newer <= PAGE) { this.tail = 0; this.limit = PAGE; }
    else this.tail = Math.max(0, this.tail - PAGE);
    this.draw(this.tail === 0);
  };

  /** Scroll to a message and mark it, without animating anything for longer than
   *  the kit's one entrance duration. */
  Thread.prototype.reveal = function (id) {
    const st = Work.state;
    if (!st.messages[id]) return false;
    const pool = this.pool(st);
    const at = pool.findIndex(m => m.id === id);
    if (at < 0) return false;
    // Park the window over it rather than rendering everything since.
    this.limit = PAGE;
    this.tail = Math.max(0, pool.length - 1 - at - Math.floor(PAGE / 2));
    this.expanded.add(st.messages[id].replyTo || id);
    this.draw();
    const node = this.nodes.get(id);
    if (!node) return false;
    node.scrollIntoView({ block: 'center' });
    node.classList.add('mflash');
    clearTimeout(this.flashT);
    this.flashT = setTimeout(() => node.classList.remove('mflash'), 1400);
    return true;
  };

  // ---------------------------------------------------------------- live

  Thread.prototype.onWork = function () {
    if (this.dead) return;
    if (!document.body.contains(this.host)) { this.unmount(); return; }
    const stick = this.atBottom();
    this.draw();
    /* The rail and the channel list are drawn by listeners that ran before this
       one, so a channel that has just been read would stay bold until the next
       change. Saying so once is cheaper than ordering the listeners; markRead is
       idempotent, so this settles immediately. */
    if (stick && markRead(this.readChannel(), Work.state)) UI.onWork();
    if (this.toEl && !this.toEl.hidden) this.paintTo();
  };

  Thread.prototype.unmount = function () {
    if (this.dead) return;
    this.dead = true;
    markRead(this.readChannel(), Work.state);
    flushSettings();
    try { this.off && this.off(); } catch (e) { /* already gone */ }
    clearInterval(this.tick);
    clearTimeout(this.flashT);
    clearTimeout(this.stickT);
    if (this.ro) { try { this.ro.disconnect(); } catch (e) {} this.ro = null; }
    if (this.feedEl) this.feedEl.removeEventListener('scroll', this.onScroll);
    if (this.box) this.box.removeEventListener('click', this.onClick);
    this.nodes.clear();
    this.replyEl = null;
    if (this.host) this.host.innerHTML = '';
    this.box = this.feedEl = this.listEl = this.compEl = this.inEl = this.pickEl = null;
  };

  function thread(el, opts) {
    if (!el) throw new Error('Messages.thread needs an element');
    return new Thread(el, opts || {});
  }

  window.Messages = {
    thread, people, unread, needsIn, markRead,
    format,                         // exported for tests; escaping happens inside
  };

  // ================================================================ inbox screen

  const KEY = s => (s.kind === 'channel' ? 'c:' + s.id : s.kind === 'agent' ? 'a:' + s.id : s.kind);

  UI.register('inbox', {
    title: 'Inbox',
    sel: { kind: 'needs' },
    thread: null,

    mount(el, params) {
      this.el = el;
      el.innerHTML = `
        <div class="ibx">
          <aside class="ibxside">
            <div class="ibxlist"></div>
          </aside>
          <section class="ibxmain">
            <header class="ibxtop"><h1></h1><span class="sub"></span><div class="actions"></div></header>
            <div class="ibxthread"></div>
          </section>
        </div>`;
      this.listEl = el.querySelector('.ibxlist');
      this.mainEl = el.querySelector('.ibxmain');
      this.hostEl = el.querySelector('.ibxthread');

      this.listEl.addEventListener('click', e => {
        const b = e.target.closest('[data-sel]');
        if (!b) return;
        this.select(JSON.parse(b.dataset.sel));
      });

      let want = this.sel;
      if (params && params.channel) want = { kind: 'channel', id: params.channel };
      else if (params && params.id) {
        const m = Work.state.messages[params.id];
        want = m ? { kind: 'channel', id: channelOf(m) } : { kind: 'needs' };
      } else if (!WorkCore.sel.needsMe(Work.state).length) {
        want = { kind: 'channel', id: 'general' };
      }
      this.sel = want;
      this.drawSide();
      this.openThread(true);
      if (params && params.id) {
        const id = params.id;
        // Synchronously, because a background window does not paint and a frame
        // callback would never come; then once more, in case the pane was still
        // being laid out and scrollIntoView had nothing to measure.
        this.thread.reveal(id);
        setTimeout(() => { if (this.thread) this.thread.reveal(id); }, 0);
      }
    },

    unmount() {
      if (this.thread) { this.thread.unmount(); this.thread = null; }
      this.el = this.listEl = this.hostEl = null;
    },

    onWork() {
      if (!this.el || !document.body.contains(this.el)) return;
      this.drawSide();               // the thread keeps itself up to date
      this.drawTop();
    },

    keys(e) {
      if (e.key === 'r' || e.key === 'Enter') {
        const ta = this.hostEl && this.hostEl.querySelector('.mcin');
        if (ta) { ta.focus(); return true; }
      }
      if (e.key === 'j' || e.key === 'k') { this.step(e.key === 'j' ? 1 : -1); return true; }
      return false;
    },

    /** Every row in the left column, in one list, so j/k can walk it. */
    rows() {
      const st = Work.state;
      const out = [
        { sel: { kind: 'needs' }, icon: '◎', label: 'Needs you', count: WorkCore.sel.needsMe(st).length, accent: true },
        { sel: { kind: 'all' }, icon: '≡', label: 'All messages' },
        { head: 'Channels' },
        { sel: { kind: 'channel', id: 'general' }, icon: '#', label: 'general',
          unread: unread('general', st), needs: needsIn('general', st) },
      ];
      for (const p of WorkCore.sel.projects(st).filter(p => p.status === 'active')) {
        out.push({ sel: { kind: 'channel', id: p.id }, icon: '#', label: p.name, color: p.color,
                   unread: unread(p.id, st), needs: needsIn(p.id, st) });
      }
      const agents = people(st).filter(p => p.kind === 'agent');
      if (agents.length) {
        out.push({ head: 'Agents' });
        const sum = new Set(WorkCore.sel.summonable(st).map(a => a.agent));
        for (const a of agents) {
          out.push({ sel: { kind: 'agent', id: a.name }, agent: a, summonable: sum.has(a.name),
                     label: a.name, waiting: WorkCore.sel.forAgent(st, a.name).length });
        }
      }
      return out;
    },

    drawSide() {
      const here = KEY(this.sel);
      this.listEl.innerHTML = this.rows().map(r => {
        if (r.head) return `<div class="ibxhead">${esc(r.head)}</div>`;
        const on = KEY(r.sel) === here;
        if (r.agent) {
          const a = r.agent;
          return `<button class="ibxrow agent ${on ? 'on' : ''}" data-sel='${esc(JSON.stringify(r.sel))}'>
            <span class="ibxdot ${a.online ? 'on' : ''}" title="${a.online ? 'online' : 'last seen ' + esc(UI.ago(a.t))}"></span>
            <span class="ibxname">${esc(shown(a.name))}${device(a.name) ? `<i>@${esc(device(a.name))}</i>` : ''}</span>
            ${r.summonable ? '<span class="mtag bolt" title="can be summoned">⚡</span>' : ''}
            ${r.waiting ? `<span class="ibxn">${r.waiting}</span>` : ''}
            <span class="ibxdoing">${esc(a.doing || (a.t ? 'idle' : ''))}</span>
          </button>`;
        }
        return `<button class="ibxrow ${on ? 'on' : ''}" data-sel='${esc(JSON.stringify(r.sel))}'>
          ${r.color ? `<span class="rail-dot" style="background:${esc(r.color)}"></span>`
                    : `<span class="ibxico">${esc(r.icon || '')}</span>`}
          <span class="ibxname">${esc(r.label)}</span>
          ${r.needs ? `<span class="ibxn needs" title="waiting on you">${r.needs}</span>` : ''}
          ${r.unread ? `<span class="ibxn">${r.unread}</span>` : ''}
          ${r.count ? `<span class="ibxn ${r.accent ? 'needs' : ''}">${r.count}</span>` : ''}
        </button>`;
      }).join('');
    },

    step(d) {
      const rows = this.rows().filter(r => r.sel);
      const at = rows.findIndex(r => KEY(r.sel) === KEY(this.sel));
      const next = rows[(at + d + rows.length) % rows.length];
      if (next) this.select(next.sel);
    },

    select(sel) {
      if (KEY(sel) === KEY(this.sel) && this.thread) return;   // don't throw away a draft
      this.sel = sel;
      this.drawSide();
      this.openThread();
    },

    title_() {
      const s = this.sel, st = Work.state;
      if (s.kind === 'needs') return { h: 'Needs you', sub: 'Questions waiting on an answer' };
      if (s.kind === 'all') return { h: 'All messages', sub: 'Every channel at once' };
      if (s.kind === 'agent') {
        const p = people(st).find(x => x.name === s.id);
        return { h: shown(s.id), sub: p && p.doing ? p.doing : (p && p.online ? 'online' : 'agent') };
      }
      if (s.id === 'general') return { h: '#general', sub: 'Everything with no project' };
      const p = st.projects[s.id];
      return { h: '#' + (p ? p.name : s.id), sub: p ? (p.notes || 'Project channel') : 'Project channel' };
    },

    drawTop() {
      if (!this.el) return;
      const t = this.title_();
      this.el.querySelector('.ibxtop h1').textContent = t.h;
      this.el.querySelector('.ibxtop .sub').textContent = t.sub || '';
    },

    openThread() {
      if (this.thread) { this.thread.unmount(); this.thread = null; }
      this.drawTop();
      const s = this.sel;
      const opts = s.kind === 'channel' ? { channel: s.id }
                 : s.kind === 'agent' ? { channel: 'general', view: { kind: 'agent', agent: s.id } }
                 : { channel: 'general', view: { kind: s.kind } };
      this.thread = thread(this.hostEl, opts);
      this.drawSide();         // the thread has just marked this channel read
    },
  });
})();

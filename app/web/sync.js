/* Atlas — cloud sync for the workspace log (WORKSPACE.md §6).
 *
 * One workspace across a MacBook, a Linux box, a Windows desktop and a phone,
 * with agents on each. The shared log lives behind the share endpoint; the local
 * `log.jsonl` is a cache of it. Same events, same reducer, same file — work.js
 * owns the cache and its bookkeeping, and this file only decides what goes out
 * and what comes in.
 *
 *   push   every event with no seq, in batches of 500, `events.push`
 *   pull   `events.pull { since: lastSeq }`, looped until it comes back empty
 *
 * A pushed event is *not* marked as sent. It gets its seq when it comes back
 * through pull, matched by eid. That one decision is what makes a lost response
 * harmless: the retry pushes the same eids, the server ignores them, and the
 * pull that follows tells us where they landed. Nothing is ever counted twice
 * and nothing is dropped because an answer went missing.
 *
 * No config in `.atlas/share.json` and there is no sync: `Sync.status.on` stays
 * false, nothing is wired up, and the app is exactly as local as it was before.
 * The key is read once, sent in `x-atlas-owner`, and never logged.
 */

const Sync = {
  /** Read by ui.js. `error` is a short phrase for people, or null when healthy. */
  status: { on: false, online: true, pending: 0, lastSync: 0, error: null },

  config: null,
  listeners: [],

  FAST: 5000,          // polling while the window is in front
  SLOW: 30000,         // polling while it is not
  MAX_BACKOFF: 60000,
  DEBOUNCE: 300,       // after a local write, before pushing
  BATCH: 500,          // events.push takes at most this many
  PULL_GUARD: 500,     // pages of events.pull in one cycle, as a stop

  backoff: 0,
  focused: true,
  _started: false,
  _stopped: false,
  _busy: null,
  _timer: null,
  _wakeTimer: null,

  // ---------------------------------------------------------------- listeners

  on(fn) {
    this.listeners.push(fn);
    return () => { const i = this.listeners.indexOf(fn); if (i >= 0) this.listeners.splice(i, 1); };
  },

  emit() {
    for (const f of this.listeners.slice()) { try { f(this.status); } catch (e) { Store.log('sync listener: ' + e); } }
    if (typeof window !== 'undefined' && window.UI && UI.syncPaint) { try { UI.syncPaint(); } catch {} }
  },

  // ---------------------------------------------------------------- config

  /** `.atlas/share.json`, which the bridge hands back as text. Anything without
   *  both an endpoint and a key means "no sync", not "broken sync". */
  parseConfig(raw) {
    let c = raw;
    if (typeof c === 'string') { try { c = JSON.parse(c); } catch { return null; } }
    if (!c || typeof c !== 'object') return null;
    const endpoint = String(c.endpoint || '').trim();
    const ownerKey = String(c.ownerKey || '');
    if (!endpoint || !ownerKey) return null;
    return { endpoint, ownerKey, viewer: String(c.viewer || '') };
  },

  // ---------------------------------------------------------------- lifecycle

  /** Called at boot. Returns whether sync is on. `raw` is for tests. */
  async start(raw) {
    if (this._started) return this.status.on;
    let cfg = null;
    try { cfg = this.parseConfig(raw !== undefined ? raw : await Store.shareConfig()); }
    catch (e) { Store.log('sync: cannot read share.json: ' + (e && e.message ? e.message : e)); }
    if (!cfg) { this.status.on = false; this.emit(); return false; }

    this.config = cfg;
    this.status.on = true;
    this.status.online = this.navOnline();
    this._started = true;
    this._stopped = false;
    Work.syncOn = true;                  // no more local snapshot compaction (§6)

    await Work.ready;
    try { await Work.normalize(); }
    catch (e) { Store.log('sync: normalise failed: ' + (e && e.message ? e.message : e)); }

    this.wire();
    this.status.pending = Work.pendingCount();
    this.emit();
    Store.log('sync: on');
    this.schedule(0);
    return true;
  },

  /** Stop polling. `status.on` stays true — sync is still configured, and
   *  cycle() still works when something asks for one by hand. */
  stop() {
    this._stopped = true;
    clearTimeout(this._timer);
    clearTimeout(this._wakeTimer);
    this._timer = this._wakeTimer = null;
  },

  navOnline() {
    const n = typeof navigator !== 'undefined' ? navigator : null;
    return !n || n.onLine !== false;
  },

  visible() {
    const d = typeof document !== 'undefined' ? document : null;
    if (d && d.visibilityState === 'hidden') return false;
    return this.focused !== false;
  },

  /** Focus, visibility and the network coming back all deserve a pull at once —
   *  the whole point is that the other device's change is already on screen. */
  wire() {
    if (this._wired) return;
    const w = typeof window !== 'undefined' ? window : null;
    if (!w || !w.addEventListener) return;
    this._wired = true;
    try { this.focused = typeof document !== 'undefined' && document.hasFocus ? document.hasFocus() : true; } catch {}
    w.addEventListener('focus', () => { this.focused = true; this.soon(); });
    w.addEventListener('blur', () => { this.focused = false; this.schedule(this.interval()); });
    w.addEventListener('online', () => { this.status.online = true; this.soon(); });
    w.addEventListener('offline', () => { this.status.online = false; this.emit(); });
    const d = typeof document !== 'undefined' ? document : null;
    if (d && d.addEventListener) {
      d.addEventListener('visibilitychange', () => {
        if (d.visibilityState === 'visible') this.soon(); else this.schedule(this.interval());
      });
    }
  },

  /** Try again now, and forgive whatever went wrong last time. */
  soon() {
    this.backoff = 0;
    this.authFailed = false;
    this.schedule(0);
  },

  interval() {
    if (this.backoff) return this.backoff;
    if (this.authFailed) return this.MAX_BACKOFF;
    return this.visible() ? this.FAST : this.SLOW;
  },

  schedule(ms) {
    clearTimeout(this._timer);
    if (!this.status.on || this._stopped) return;
    this._timer = setTimeout(() => this.tick(), ms);
  },

  async tick() {
    await this.cycle();
    this.schedule(this.interval());
  },

  /** work.js calls this after any local write, including lines an agent on this
   *  Mac appended to the file. Pushes promptly, but not once per keystroke. */
  wake() {
    if (!this.status.on) return;
    const n = Work.pendingCount();
    if (n !== this.status.pending) { this.status.pending = n; this.emit(); }
    if (this.backoff || this.authFailed || this._stopped) return;   // the retry timer owns the cadence
    clearTimeout(this._wakeTimer);
    this._wakeTimer = setTimeout(() => { this._wakeTimer = null; this.schedule(0); }, this.DEBOUNCE);
  },

  // ---------------------------------------------------------------- the wire

  /* A file:// page inside WKWebView sends `Origin: null`; the server answers
     `access-control-allow-origin: *` and names x-atlas-owner in its preflight,
     which WebKit accepts. Verified against the dev server from a real WKWebView
     before this was written, so there is no bridge detour here. */
  async post(action, body) {
    const c = this.config;
    if (!c) throw new Error('sync is not configured');
    const res = await fetch(c.endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-atlas-owner': c.ownerKey },
      body: JSON.stringify(Object.assign({ action }, body)),
    });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    if (!res.ok) {
      const err = new Error((data && data.error && data.error.message) || ('HTTP ' + res.status));
      err.status = res.status;
      err.code = data && data.error && data.error.code;
      throw err;
    }
    return data || {};
  },

  /** What goes on the wire: the event as written, minus any seq. */
  wireEvent(e) {
    const out = Object.assign({}, e);
    delete out.seq;
    if (typeof out.t !== 'number') out.t = Date.now();
    if (!out.by) out.by = 'me';
    return out;
  },

  // ---------------------------------------------------------------- one cycle

  /** Push what is unsent, then pull what is new. One rewrite at most, because
   *  every page of the pull is collected and handed to work.js in one go. */
  async cycle() {
    if (!this.status.on) return this.status;
    if (this._busy) return this._busy;
    this._busy = (async () => {
      try {
        await Work.flush();
        await this.push();
        await this.pull();
        this.backoff = 0;
        this.authFailed = false;
        this.status.online = true;
        this.status.error = null;
        this.status.lastSync = Date.now();
      } catch (e) {
        this.fail(e);
      } finally {
        this.status.pending = Work.pendingCount();
        this.emit();
      }
      return this.status;
    })();
    try { return await this._busy; } finally { this._busy = null; }
  },

  async push() {
    const pending = Work.pending();
    if (!pending.length) return 0;
    for (let i = 0; i < pending.length; i += this.BATCH) {
      const batch = pending.slice(i, i + this.BATCH).map(e => this.wireEvent(e));
      await this.post('events.push', { events: batch });
    }
    return pending.length;
  },

  async pull() {
    let since = Work.lastSeq();
    const rows = [];
    for (let page = 0; page < this.PULL_GUARD; page++) {
      const r = await this.post('events.pull', { since });
      const batch = (r.events || []).slice().sort((a, b) => (Number(a.seq) || 0) - (Number(b.seq) || 0));
      if (!batch.length) break;
      let top = since;
      for (const e of batch) { const s = Number(e.seq) || 0; if (s > top) top = s; }
      rows.push(...batch);
      if (top <= since) break;                    // a server that never advances
      since = top;
    }
    if (!rows.length) return null;
    return Work.integrate(rows);
  },

  /** Nothing here ever carries the key, in a message or a log line. */
  fail(e) {
    const status = e && e.status;
    if (status === 401 || status === 403) {
      this.authFailed = true;
      this.status.online = true;
      this.status.error = 'key rejected';
      this.backoff = this.MAX_BACKOFF;
      Store.log('sync: the workspace key was rejected — check .atlas/share.json');
    } else {
      this.status.online = false;
      this.status.error = status ? 'server error' : 'offline';
      this.backoff = Math.min(this.backoff ? this.backoff * 2 : this.FAST, this.MAX_BACKOFF);
      Store.log('sync: ' + (e && e.message ? e.message : String(e)) + ' — retrying in ' + Math.round(this.backoff / 1000) + 's');
    }
  },

  // ---------------------------------------------------------------- the rail

  /** ui.js shows nothing while this is healthy. A dot and a few words otherwise:
   *  sync is plumbing, and plumbing you can see is plumbing that is leaking. */
  railHTML() {
    const s = this.status;
    if (!s.on) return '';
    if (s.online && !s.error && !s.pending) return '';
    const unsent = s.pending ? s.pending + ' unsent' : '';
    const what = s.error === 'key rejected' ? 'key rejected'
      : !s.online ? ['offline', unsent].filter(Boolean).join(' · ')
      : s.error ? [s.error, unsent].filter(Boolean).join(' · ')
      : unsent;
    if (!what) return '';
    const bad = !s.online || !!s.error;
    return `<div class="rail-sync${bad ? ' bad' : ''}" title="Workspace sync">` +
           `<span class="rail-sync-dot"></span><span class="rail-label">${UI.esc(what)}</span></div>`;
  },
};

window.Sync = Sync;

/* app.js boots on DOMContentLoaded and Work.load() is part of that boot, so
   start() waits on Work.ready rather than on any particular ordering here. */
if (typeof document !== 'undefined' && document.addEventListener) {
  const go = () => { Sync.start().catch(e => Store.log('sync.start: ' + (e && e.message ? e.message : e))); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', go);
  else setTimeout(go, 0);
}

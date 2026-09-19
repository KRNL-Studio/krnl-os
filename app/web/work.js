/* Atlas — the workspace store.
 *
 * Projects, tasks and messages, held in memory and written to
 * ~/Atlas/.workspace/log.jsonl. work-core.js decides what an event means; this
 * file decides when one is written and when the log is read back. Nothing else
 * in the app touches the log.
 *
 * The shape is the board's, for the board's reasons (SPEC §13.3): an append-only
 * log several writers share. A write applies to state at once and is appended a
 * beat later, so ticking a box is instant and a burst of them is one write. When
 * someone else appends, only the lines past what we have applied are replayed —
 * a reload would throw away the caller's scroll position, the palette, and any
 * screen state, for data we already have.
 */

/* The log is the record and it is cheap to read, so it is allowed to get long
   before it is folded up. Same bound as a board's history. */
const COMPACT_AT = 5000;

const Work = {
  state: WorkCore.empty(),
  me: 'me',
  sel: WorkCore.sel,

  loaded: false,
  applied: 0,          // log lines already reflected in state, ours included
  listeners: [],

  _buf: [],
  _timer: null,
  _inflight: null,

  // ---------------------------------------------------------------- reading

  async load() {
    let text = '';
    try { text = (await Store.readWork())?.text || ''; }
    catch (e) { Store.log('work.load failed: ' + (e?.message || e)); }
    const lines = WorkCore.parse(text);
    this.state = WorkCore.empty();
    for (const e of lines) WorkCore.reduce(this.state, e);
    this.applied = lines.length;
    this.loaded = true;
    this.emit();
    return this.state;
  },

  on(fn) {
    this.listeners.push(fn);
    return () => { const i = this.listeners.indexOf(fn); if (i >= 0) this.listeners.splice(i, 1); };
  },

  emit() { for (const f of this.listeners.slice()) { try { f(); } catch (e) { Store.log('work listener: ' + e); } } },

  // ---------------------------------------------------------------- writing

  /** Upsert. `id` null creates one and returns it; patch is a shallow merge,
   *  and null on a field deletes it. */
  put(kind, id, patch, by) {
    const prefix = { task: 't', project: 'p', msg: 'm', run: 'r' }[kind];
    if (!prefix) throw new Error('unknown kind ' + kind);
    const key = id || WorkCore.id(prefix);
    this.append(WorkCore.event(by || this.me, kind + '.put', { id: key, patch: patch || {} }));
    return key;
  },

  del(kind, id, by) {
    if (!id) return;
    this.append(WorkCore.event(by || this.me, kind + '.del', { id }));
  },

  /** An agent check-in from the app's side; agents write their own. */
  ping(agent, doing) {
    this.append(WorkCore.event(agent, 'agent.ping', { agent, doing: doing || '' }));
  },

  /** Apply now, tell everyone now, write shortly. */
  append(ev) {
    WorkCore.reduce(this.state, ev);
    this._buf.push(JSON.stringify(ev));
    this.emit();
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 150);
    return ev;
  },

  async flush() {
    clearTimeout(this._timer);
    if (!this._buf.length) return;
    const lines = this._buf;
    this._buf = [];
    /* Hold the write so an external change can wait for it.
     *
     * Between the bytes landing and `applied` counting them, a watcher reading
     * the file sees lines we wrote as lines someone else wrote. Replaying them
     * is harmless — a put is the same patch applied twice — but the count would
     * then be moved twice and the next real change would be skipped. */
    this._inflight = (async () => {
      try {
        await Store.appendWork(lines);
        this.applied += lines.length;
      } catch (e) {
        Store.log('work.append failed, keeping the lines: ' + (e?.message || e));
        this._buf = lines.concat(this._buf);      // try again with the next write
      }
    })();
    await this._inflight;
    this._inflight = null;
    if (this.applied > COMPACT_AT) await this.compact();
  },

  /** Fold the whole log into one snapshot line. Nothing is lost: the state a
   *  snapshot carries is exactly what replaying every line before it produced. */
  async compact() {
    const line = JSON.stringify({ t: Date.now(), ev: 'snapshot', state: this.state });
    try {
      await Store.compactWork(line);
      this.applied = 1;
      Store.log('work: compacted the log to a snapshot');
    } catch (e) { Store.log('work.compact failed: ' + (e?.message || e)); }
  },

  // ---------------------------------------------------------------- external

  /** The shell saw log.jsonl change. Replay only what is new. */
  async externalChange() {
    if (!this.loaded) return;
    if (this._buf.length) await this.flush();     // our own lines go first
    if (this._inflight) await this._inflight;
    try {
      const text = (await Store.readWork())?.text || '';
      const lines = WorkCore.parse(text);
      if (lines.length === this.applied) return;
      if (lines.length < this.applied) {
        // Shorter than what we have applied: someone compacted it. There is no
        // shared prefix left to count from, so start again from the file.
        this.state = WorkCore.empty();
        for (const e of lines) WorkCore.reduce(this.state, e);
        this.applied = lines.length;
        Store.log(`work.externalChange: log rewritten, replayed ${lines.length} lines`);
      } else {
        const fresh = lines.slice(this.applied);
        for (const e of fresh) WorkCore.reduce(this.state, e);
        this.applied = lines.length;
        Store.log(`work.externalChange: applied ${fresh.length} new lines`);
      }
      this.emit();
    } catch (e) {
      Store.log('work.externalChange error: ' + (e?.message || e));
    }
  },
};

window.Work = Work;

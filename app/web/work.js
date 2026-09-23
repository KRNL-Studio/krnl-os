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
 *
 * With sync on (WORKSPACE.md §6) the file stops being the record and becomes a
 * cache of the shared log, with one invariant:
 *
 *     log.jsonl = [ events the server has ordered, each carrying its seq ]
 *              ++ [ local events it has not seen yet, with no seq ]
 *
 * so the last seq is simply the largest seq in the file and no sidecar cursor is
 * needed. `Work.events` is that file's image in memory, in file order, and
 * `applied` is how many of its entries are physically on disk — the tail past
 * `applied` is what is buffered for the next append. Everything here keeps those
 * two true; sync.js only decides what to send and what arrives.
 */

/* The log is the record and it is cheap to read, so it is allowed to get long
   before it is folded up. Same bound as a board's history. Compaction is off
   while sync is on: a snapshot line has no place in a shared log (§6). */
const COMPACT_AT = 5000;

/* A stable 128-bit digest of a string, as 32 hex characters. Not a hash anyone
   is attacking — it exists so that two devices reading the same legacy line
   invent the same `eid` for it and the server can then dedupe them. FNV-1a over
   four seeds, which is plenty to keep a personal log collision-free. */
function digest(str) {
  const s = String(str);
  const pass = seed => {
    let h = seed >>> 0;
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    return h >>> 0;
  };
  const a = pass(0x811c9dc5), b = pass(0x01000193), c = pass(0x9e3779b9), d = pass(0x85ebca6b);
  const mix = (x, y) => (Math.imul(x ^ y, 2246822519) >>> 0);
  return [a, mix(b, s.length), c, mix(d, a)].map(n => n.toString(16).padStart(8, '0')).join('');
}

/** The eid an event written before eids existed gets. Deterministic, so the same
 *  line on two devices is one event on the server. Two byte-identical lines
 *  collapse into one — which is safe, because every event this log carries is
 *  idempotent: the same put, del or ping applied twice is the first one. */
function legacyEid(e) {
  const bare = Object.assign({}, e);
  delete bare.eid; delete bare.seq;
  return 'e_h' + digest(JSON.stringify(bare));
}

/** A `snapshot` line, turned back into the events that would produce it.
 *
 *  A snapshot cannot be pushed: the shared log has no such line, and a device
 *  that replayed one would throw away everything another device had said before
 *  it. So on the first sync the snapshot is expanded into one put per item, with
 *  deterministic eids drawn from the snapshot's own contents, and the snapshot
 *  line itself is dropped. Replaying the result gives the same state, with one
 *  wrinkle: a done task's `doneAt` becomes its `updated`, because that is all a
 *  single put can say. */
function expandSnapshot(e) {
  const st = e.state || {};
  const base = digest(JSON.stringify(st));
  const at = e.t || Date.now();
  const out = [];
  for (const [bucket, kind] of [['tasks', 'task'], ['projects', 'project'], ['messages', 'msg'], ['runs', 'run']]) {
    const items = st[bucket] || {};
    for (const id of Object.keys(items).sort()) {
      const item = Object.assign({}, items[id]);
      out.push({
        eid: 'e_s' + digest(base + '|' + kind + '|' + id),
        t: Number(item.updated) || Number(item.created) || at,
        by: item.by || 'me',
        ev: kind + '.put', id, patch: item,
      });
    }
  }
  const agents = st.agents || {};
  for (const name of Object.keys(agents).sort()) {
    const a = agents[name] || {};
    out.push({
      eid: 'e_s' + digest(base + '|agent|' + name),
      t: Number(a.t) || at, by: name,
      ev: 'agent.ping', agent: name, doing: a.doing || '', runner: !!a.runner,
    });
  }
  // Sorted by time so the expansion reads like a log. Each id appears exactly
  // once, so the order cannot change the state — only how the file looks.
  return out.sort((x, y) => x.t - y.t);
}

/** First one wins. Anything without an eid is left alone; normalize() gives it one. */
function dedupe(events) {
  const seen = new Set();
  const out = [];
  for (const e of events) {
    if (e.eid) { if (seen.has(e.eid)) continue; seen.add(e.eid); }
    out.push(e);
  }
  return out;
}

/** Everything a log has to have before it can be pushed: an eid on every event
 *  and no snapshot lines. Pure apart from filling in the eid it invents, and
 *  deterministic, so running it on the same file twice — here and again when a
 *  rewrite re-reads the disk — gives the same answer both times. */
function normalizeEvents(events) {
  let changed = false;
  const out = [];
  for (const e of events) {
    if (e.ev === 'snapshot') { out.push(...expandSnapshot(e)); changed = true; continue; }
    if (!e.eid) { e.eid = legacyEid(e); changed = true; }
    out.push(e);
  }
  const list = dedupe(out);
  if (list.length !== out.length) changed = true;
  return { list, changed };
}

const Work = {
  state: WorkCore.empty(),
  me: 'me',
  sel: WorkCore.sel,

  loaded: false,
  /** Entries of `events` already on disk. The rest are waiting for an append. */
  applied: 0,
  /** This file's image in memory, in file order. sync.js reads and reorders it. */
  events: [],
  listeners: [],

  /** Set by sync.js when there is an endpoint. It turns local compaction off. */
  syncOn: false,
  /** Events whose seq we know but whose line on disk does not say so yet. */
  dirtySeqs: 0,

  _buf: [],
  _timer: null,
  _chain: Promise.resolve(),

  /** Resolves once load() has run, so sync can wait for the cache to exist. */
  ready: null,
  _ready: null,

  // ---------------------------------------------------------------- reading

  async load() {
    let text = '';
    try { text = (await Store.readWork())?.text || ''; }
    catch (e) { Store.log('work.load failed: ' + (e?.message || e)); }
    const lines = WorkCore.parse(text);
    const buffered = this._buf.slice();          // written before the file was read
    this.state = WorkCore.empty();
    for (const e of lines) WorkCore.reduce(this.state, e);
    for (const e of buffered) WorkCore.reduce(this.state, e);
    this.events = lines.concat(buffered);
    this.applied = lines.length;
    this.dirtySeqs = 0;
    this.loaded = true;
    if (this._ready) { this._ready(); this._ready = null; }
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

  /** Apply now, tell everyone now, write shortly, push shortly after that. */
  append(ev) {
    if (!ev.eid) ev.eid = WorkCore.id('e');       // every event carries one (§6)
    WorkCore.reduce(this.state, ev);
    this.events.push(ev);
    this._buf.push(ev);
    this.emit();
    clearTimeout(this._timer);
    this._timer = setTimeout(() => this.flush(), 150);
    this.wake();
    return ev;
  },

  /** Tell sync there is something to send. Silent when there is no sync. */
  wake() {
    const s = typeof window !== 'undefined' && window.Sync;
    if (s && s.wake) { try { s.wake(); } catch (e) { Store.log('sync.wake: ' + e); } }
  },

  /* Writes are serialised through one chain rather than racing.
   *
   * Between the bytes landing and `applied` counting them, a watcher reading the
   * file sees lines we wrote as lines someone else wrote. Replaying them is
   * harmless — a put is the same patch applied twice — but the count would then
   * move twice and the next real change would be skipped. Anything that needs
   * the file settled awaits flush(). */
  async flush() {
    clearTimeout(this._timer);
    const run = () => this._writeBuf();
    this._chain = this._chain.then(run, run);
    await this._chain;
    if (!this.syncOn && this.applied > COMPACT_AT) await this.compact();
  },

  async _writeBuf() {
    if (!this._buf.length) return;
    const evs = this._buf;
    this._buf = [];
    try {
      await Store.appendWork(evs.map(e => JSON.stringify(e)));
      this.applied += evs.length;
    } catch (e) {
      Store.log('work.append failed, keeping the lines: ' + (e?.message || e));
      this._buf = evs.concat(this._buf);          // try again with the next write
    }
  },

  /** Fold the whole log into one snapshot line. Nothing is lost: the state a
   *  snapshot carries is exactly what replaying every line before it produced.
   *  Off while sync is on — see §6 and rewrite() below. */
  async compact() {
    if (this.syncOn) return;
    return this._serial(async () => {
      await this._writeBuf();
      /* A local agent may have appended lines the watcher has not replayed yet.
         A snapshot of our state would silently drop them, so leave the log alone
         until externalChange has caught up; the next flush tries again. */
      let onDisk = null;
      try { onDisk = WorkCore.parse((await Store.readWork())?.text || ''); }
      catch (e) { Store.log('work.compact: cannot read the log: ' + (e?.message || e)); return; }
      if (onDisk.length !== this.applied) return;
      const line = JSON.stringify({ t: Date.now(), ev: 'snapshot', state: this.state });
      try {
        await Store.compactWork(line);
        this.events = WorkCore.parse(line).concat(this._buf);
        this.applied = 1;
        Store.log('work: compacted the log to a snapshot');
      } catch (e) { Store.log('work.compact failed: ' + (e?.message || e)); }
    });
  },

  /** Run fn on the write chain, so no append can land between its read and its replace. */
  _serial(fn) {
    const p = this._chain.then(fn, fn);
    this._chain = p.catch(() => {});
    return p;
  },

  // ---------------------------------------------------------------- sync (§6)

  /** Events the server has not acknowledged: the no-seq tail. */
  pending() { return this.events.filter(e => e.seq === undefined); },

  pendingCount() {
    let n = 0;
    for (const e of this.events) if (e.seq === undefined) n++;
    return n;
  },

  /** The cursor. No sidecar: it is the largest seq the cache holds. */
  lastSeq() {
    let top = 0;
    for (const e of this.events) { const s = e.seq; if (typeof s === 'number' && s > top) top = s; }
    return top;
  },

  /** Give every event an eid and turn any snapshot line back into puts, so the
   *  whole log can be pushed. Runs once, before the first sync of a log that
   *  older code wrote. Returns true if the cache was rewritten. */
  async normalize() {
    await this.flush();
    const { list, changed } = normalizeEvents(this.events);
    if (!changed) return false;
    Store.log(`work: first sync — ${this.events.length} line(s) normalised to ${list.length} event(s)`);
    return this.rewrite(list);
  },

  /** Events the server just handed us, ascending by seq. Returns what happened.
   *
   *  Three outcomes, cheapest first. If every eid was already here, all we
   *  learned is seq numbers: they are recorded in memory and written out at the
   *  next rewrite, because a file whose lines are already in the right order is
   *  already correct. If the cache is a prefix of where it should be, the new
   *  events are reduced and appended. Otherwise the order differs — a foreign
   *  event landed in front of something still unsent — and the cache is rebuilt. */
  async integrate(rows) {
    const nil = { foreign: 0, learned: 0, appended: 0, rewrote: false };
    if (!rows || !rows.length) return nil;
    await this.flush();

    const byEid = new Map();
    for (const e of this.events) if (e.eid) byEid.set(e.eid, e);

    /* Learned seqs are held back rather than written onto the events straight
     * away. The cursor is the largest seq the cache holds, so recording a seq
     * before the foreign events that share its range are safely stored would
     * move the cursor past them and they would never be pulled again. Nothing
     * is committed until the write that makes it true has succeeded. */
    const learn = new Map();
    const fresh = [];
    for (const r of rows) {
      if (!r || !r.eid) continue;
      const seq = Number(r.seq) || 0;
      const have = byEid.get(r.eid);
      if (have) {
        // Ours coming home, or the same event delivered twice. Either way the
        // only news is where it sits in the server's order.
        if (have.seq === undefined && !learn.has(r.eid)) learn.set(r.eid, seq);
        continue;
      }
      const e = Object.assign({}, r, { seq });
      byEid.set(e.eid, e);
      fresh.push(e);
    }
    const learned = learn.size;
    if (!fresh.length && !learned) return nil;

    const seqOf = e => (e.seq !== undefined ? e.seq : learn.get(e.eid));
    const all = this.events.concat(fresh);
    const ordered = all.filter(e => seqOf(e) !== undefined).sort((a, b) => seqOf(a) - seqOf(b));
    const tail = all.filter(e => seqOf(e) === undefined);
    const desired = ordered.concat(tail);

    const commitSeqs = () => {
      for (const [eid, seq] of learn) {
        const e = byEid.get(eid);
        if (e && e.seq === undefined) { e.seq = seq; this.dirtySeqs++; }
      }
    };

    let common = 0;
    while (common < this.events.length && common < desired.length &&
           this.events[common].eid === desired[common].eid) common++;

    if (common === this.events.length && common === desired.length) {
      /* Only seqs moved, and every one of them is ours coming home with nothing
         foreign in between. The lines on disk are already in the right order, so
         the seqs are recorded in memory and written out at the next rewrite. A
         restart before that just pulls them again and matches them by eid. */
      commitSeqs();
      return { foreign: 0, learned, appended: 0, rewrote: false };
    }

    if (common === this.events.length) {
      commitSeqs();
      const add = desired.slice(common);
      for (const e of add) WorkCore.reduce(this.state, e);
      this.events = desired;
      this._buf = add.concat(this._buf);          // written by the flush below
      await this.flush();
      this.emit();
      return { foreign: fresh.length, learned, appended: add.length, rewrote: false };
    }

    const rewrote = await this.rewrite(desired, learn);
    // A rewrite that failed committed nothing: the foreign events are not in the
    // cache and the cursor has not moved, so the next pull brings them again.
    return { foreign: rewrote ? fresh.length : 0, learned: rewrote ? learned : 0, appended: 0, rewrote };
  },

  /** Replace the cache with `next`, in that order, and rebuild state from it.
   *
   *  `work.compact` is a whole-file atomic replace — the shell writes whatever
   *  string it is handed — so a rewrite needs no new bridge method. Two things
   *  make it safe to swap the file under other writers. Everything on disk that
   *  `next` does not mention is carried across first, so an agent's append
   *  cannot be dropped by the replace; and anything the user types while the
   *  write is in flight is still in `_buf`, so it goes back on the tail
   *  afterwards and is written by the next append. State is then replayed from
   *  the whole list, which is the only way to be sure nothing landed twice. */
  rewrite(next, learn) {
    return this._serial(() => this._rewrite(next, learn));
  },

  async _rewrite(next, learn) {
    await this._writeBuf();

    let onDisk = [];
    try { onDisk = WorkCore.parse((await Store.readWork())?.text || ''); }
    catch (e) { Store.log('work.rewrite: cannot read the log, not rewriting: ' + (e?.message || e)); return false; }

    /* Read the disk the same way normalize() read it, or a snapshot line the
       caller has just expanded would come straight back as something unknown. */
    const known = new Set();
    for (const e of next) if (e.eid) known.add(e.eid);
    const strays = [];
    for (const e of normalizeEvents(onDisk).list) {
      if (known.has(e.eid)) continue;
      known.add(e.eid);
      delete e.seq;                                // it is on disk, not on the server
      strays.push(e);
    }
    if (strays.length) Store.log(`work.rewrite: kept ${strays.length} line(s) written underneath us`);

    const list = dedupe(next.concat(strays));
    const seqFor = e => (e.seq === undefined && learn && learn.has(e.eid)
      ? Object.assign({}, e, { seq: learn.get(e.eid) }) : e);
    const text = list.map(e => JSON.stringify(seqFor(e))).join('\n') + '\n';
    try { await Store.compactWork(text); }
    catch (e) { Store.log('work.rewrite failed, cache left as it was: ' + (e?.message || e)); return false; }

    // The file says so now, so the events may say so too.
    if (learn) for (const e of list) if (e.seq === undefined && learn.has(e.eid)) e.seq = learn.get(e.eid);

    /* The file is now exactly `list`. Anything appended while that was in flight
       is in `_buf` and nowhere else — unless it is already in `list`, in which
       case it is durable and must not be written a second time. */
    const have = new Set(list.map(e => e.eid));
    this._buf = this._buf.filter(e => !have.has(e.eid));
    this.events = list.concat(this._buf);
    this.applied = list.length;
    this.dirtySeqs = 0;

    this.state = WorkCore.empty();
    for (const e of this.events) WorkCore.reduce(this.state, e);
    this.emit();
    this.wake();
    Store.log(`work: cache rewritten, ${list.length} event(s) in server order`);
    return true;
  },

  // ---------------------------------------------------------------- external

  /** The shell saw log.jsonl change. Replay only what is new.
   *
   *  An agent on this Mac in local mode appends straight to the file. Those
   *  lines have no seq, so they join the unsent tail and go out on the next
   *  push. The bookkeeping survives a rewrite because `applied` is always the
   *  number of lines on disk, however they got there — appended or replaced. */
  async externalChange() {
    if (!this.loaded) return;
    await this.flush();                           // our own lines go first
    try {
      const text = (await Store.readWork())?.text || '';
      const lines = WorkCore.parse(text);
      // Past `applied` sit our own writes that have not reached the file yet.
      const unwritten = this.events.slice(this.applied);
      const prefixIntact = this.applied === 0 ||
        (lines.length >= this.applied && !!lines[this.applied - 1] &&
         !!this.events[this.applied - 1] &&
         lines[this.applied - 1].eid === this.events[this.applied - 1].eid);

      if (lines.length === this.applied && prefixIntact) return;

      if (!prefixIntact || lines.length < this.applied) {
        // Compacted, rewritten, or replaced underneath us: there is no shared
        // prefix left to count from, so start again from the file.
        this.events = lines.concat(unwritten);
        this.applied = lines.length;
        this.dirtySeqs = 0;
        this.state = WorkCore.empty();
        for (const e of this.events) WorkCore.reduce(this.state, e);
        Store.log(`work.externalChange: log rewritten, replayed ${this.events.length} event(s)`);
      } else {
        const fresh = lines.slice(this.applied);
        this.events = this.events.slice(0, this.applied).concat(fresh, unwritten);
        this.applied = lines.length;
        if (unwritten.length) {
          // The new lines belong in front of what we have not written yet, so
          // the cheap "reduce only the new ones" shortcut would apply them in
          // the wrong order. Replay instead; it is exact, and this is rare.
          this.state = WorkCore.empty();
          for (const e of this.events) WorkCore.reduce(this.state, e);
        } else {
          for (const e of fresh) WorkCore.reduce(this.state, e);
        }
        Store.log(`work.externalChange: applied ${fresh.length} new line(s)`);
      }
      this.emit();
      this.wake();
    } catch (e) {
      Store.log('work.externalChange error: ' + (e?.message || e));
    }
  },
};

Work.ready = new Promise(res => { Work._ready = res; });

window.Work = Work;
window.WorkInternals = { digest, legacyEid, expandSnapshot, dedupe };

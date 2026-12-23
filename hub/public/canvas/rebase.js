/*
 * Two people change one board at once. Each canvas applies its own change the moment it is
 * made and learns the server's order afterwards. A canvas that only skipped its own changes when
 * they came back, and put everyone else's on top, ended up with the same operations applied in
 * a different order from the next canvas: for a card's text each showed the other's words, and
 * the snapshot it then saved kept them.
 *
 * The server's order is the one that counts. Our unconfirmed operations come off the board with
 * their inverses, what the server sent goes on in its order, and whatever is still unconfirmed
 * goes back on top. Loaded before app.js; hub/tests/canvasRebase.test.ts runs this file directly.
 */
(function (root) {
  /**
   * Fold a batch from the server into a board that carries our unconfirmed operations.
   *
   * pending    our operations the server has not confirmed, oldest first: { hid, op, inv }.
   *            Confirmed ones are removed from it, and `inv` of the others is replaced.
   * entries    the batch, in the server's order: { hid, op, ... }. `op` is null when unreadable.
   * valid      (op) => boolean: this canvas knows how to apply it.
   * apply      (op) => inverse. Changes the board, and throws when the op no longer fits it.
   * reapplied  (item, inverse) => void, told when a pending operation went back on with a new inverse.
   *
   * Returns { fresh, confirmed, skipped, dropped, inverses }: the entries from others that were
   * applied, our own that the batch confirmed, the entries that could not be applied (with the
   * error), our own that no longer fit the board after the others' changes, and the inverse each
   * applied entry has on this board.
   *
   * An entry carries the inverse it had where it was made. Two people replacing one paragraph
   * each have "put back the original" as theirs, so undoing the second here would throw away the
   * first as well. What undoes an entry here is what applying it here returned: `inverses` for
   * others' entries, and `reapplied` for our own confirmed in the server's order.
   */
  function fold({ pending, entries, valid, apply, reapplied }) {
    const out = { fresh: [], confirmed: [], skipped: [], dropped: [], inverses: new Map() };
    const mine = new Map(pending.map((p) => [p.hid, p]));
    const batch = entries.filter(Boolean);
    const isMine = (e) => !!e.hid && mine.has(e.hid);
    const readable = (e) => !!e.op && valid(e.op);

    // Nothing from anyone else would change the board: our own coming back is only a receipt.
    const others = batch.filter((e) => !isMine(e));
    if (!others.some(readable)) {
      for (const e of batch) {
        if (isMine(e)) {
          out.confirmed.push(mine.get(e.hid));
          mine.delete(e.hid);
        } else out.skipped.push({ entry: e, error: null });
      }
      settle(pending, mine);
      return out;
    }

    // Take our unconfirmed changes off, newest first. The board is then what the server has.
    for (let i = pending.length - 1; i >= 0; i--) {
      try {
        apply(pending[i].inv);
      } catch {
        // An inverse that no longer fits has nothing left to undo.
      }
    }
    // The server's operations, in its order. Ours are among them: they are applied from the server's copy.
    for (const e of batch) {
      const own = isMine(e) ? mine.get(e.hid) : null;
      if (own) {
        mine.delete(e.hid);
        out.confirmed.push(own);
      }
      const op = readable(e) ? e.op : own ? own.op : null;
      if (!op) {
        if (!own) out.skipped.push({ entry: e, error: null });
        continue;
      }
      try {
        const inverse = apply(op);
        if (own) reapplied?.(own, inverse);
        else {
          out.fresh.push(e);
          out.inverses.set(e, inverse);
        }
      } catch (error) {
        // Ours no longer fitting is no news to the person who made it; someone else's is reported.
        if (!own) out.skipped.push({ entry: e, error });
      }
    }
    // What is still unconfirmed goes back on top, with an inverse for the board it now sits on.
    const rest = pending.filter((p) => mine.has(p.hid));
    for (const p of rest) {
      try {
        p.inv = apply(p.op);
        reapplied?.(p, p.inv);
      } catch {
        p.inv = { type: 'noop' };
        reapplied?.(p, p.inv);
        out.dropped.push(p);
      }
    }
    settle(pending, mine);
    return out;
  }

  /** `pending` keeps only what is still unconfirmed, in place. */
  function settle(pending, mine) {
    for (let i = pending.length - 1; i >= 0; i--) if (!mine.has(pending[i].hid)) pending.splice(i, 1);
  }

  /**
   * Cards made at the same moment in two canvases land in the same place in both. Each canvas
   * runs this on the same two cards, and the one with the larger id is the one that moves, so
   * exactly one of them does and no change is made in both.
   *
   * mine     cards this canvas made a moment ago
   * theirs   cards others made, which have just arrived
   * overlaps (a, b) => boolean
   */
  function makeRoom(mine, theirs, overlaps) {
    return mine.filter((m) => theirs.some((t) => t.id !== m.id && t.id < m.id && overlaps(m, t)));
  }

  /**
   * Text two people changed from the same starting point, with both changes kept, as a shared
   * document keeps them (KOB-101). `base` is what both started from, `theirs` what the board holds
   * now, `mine` what this edit wrote. Every character either one added is kept, theirs first where
   * both wrote at one place, and a character either one deleted stays deleted.
   * convex/lib/textMerge.ts is the server's copy; tests/boardOpsParity.test.ts runs both.
   */
  function mergeText(base, theirs, mine) {
    if (theirs === base || theirs === mine) return mine;
    if (mine === base) return theirs;
    const from = Array.from(base);
    const a = changes(from, Array.from(theirs));
    const b = changes(from, Array.from(mine));
    let out = '';
    for (let p = 0; p <= from.length; p++) {
      out += (a.added.get(p) || '') + (b.added.get(p) || '');
      if (p < from.length && !a.gone.has(p) && !b.gone.has(p)) out += from[p];
    }
    return out;
  }

  /** What turns `a` into `b`: the text added before each place in `a`, and the places deleted. */
  function changes(a, b) {
    const added = new Map();
    const gone = new Set();
    for (const [at, cut, put] of hunks(a, b)) {
      if (put.length) added.set(at, (added.get(at) || '') + put.join(''));
      for (let i = at; i < at + cut; i++) gone.add(i);
    }
    return { added, gone };
  }

  // Past this many single edits the two texts are simply different: one replacement.
  const MOST_EDITS = 1000;

  /**
   * The changes from `a` to `b` (arrays of characters) as [at, deleted count, inserted characters],
   * in order. A short stretch left alone between two larger changes joins them, so a rewritten
   * sentence is one replacement rather than a scatter of letters that happened to survive.
   */
  function hunks(a, b) {
    let start = 0;
    while (start < a.length && start < b.length && a[start] === b[start]) start++;
    let end = 0;
    while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    const x = a.slice(start, a.length - end);
    const y = b.slice(start, b.length - end);
    if (!x.length && !y.length) return [];
    // Runs: ['=', n] kept, or ['~', cut, put] changed, in the order they occur.
    const runs = diff(x, y) ?? [['~', x.length, y]];
    for (let i = 1; i < runs.length - 1; i++) {
      const [before, kept, after] = [runs[i - 1], runs[i], runs[i + 1]];
      if (kept[0] !== '=' || before[0] !== '~' || after[0] !== '~') continue;
      if (kept[1] > Math.max(before[1], before[2].length) || kept[1] > Math.max(after[1], after[2].length)) continue;
      // `kept` sits in both texts: x from where `before` starts, and y likewise.
      const at = runs.slice(0, i - 1).reduce((n, r) => n + r[1], 0);
      const same = x.slice(at + before[1], at + before[1] + kept[1]);
      runs.splice(i - 1, 3, ['~', before[1] + kept[1] + after[1], [...before[2], ...same, ...after[2]]]);
      // The joined change may now outweigh the stretch kept before it: look there again.
      i = Math.max(0, i - 3);
    }
    const out = [];
    let at = start;
    for (const r of runs) {
      if (r[0] === '~')
        out.push(leftOfSpace(a, [at, r[1], r[2]], out.length ? out[out.length - 1][0] + out[out.length - 1][1] : 0));
      at += r[1];
    }
    return out;
  }

  /* A word added or deleted next to a space could take the space before it or the one after;
     both read the same. It takes the one before, always, so two people who each delete a word
     of one sentence leave one space between what is left, not two. `floor` is where the change
     before it ends. */
  function leftOfSpace(a, [at, cut, put], floor) {
    if (cut && put.length) return [at, cut, put];
    while (at > floor && /\s/.test(a[at - 1])) {
      if (cut && a[at - 1] === a[at + cut - 1]) at--;
      else if (!cut && a[at - 1] === put[put.length - 1]) {
        put = [a[at - 1], ...put.slice(0, -1)];
        at--;
      } else break;
    }
    return [at, cut, put];
  }

  /** Myers' shortest edit script from x to y as runs, or null past MOST_EDITS. */
  function diff(x, y) {
    const n = x.length,
      m = y.length;
    const off = MOST_EDITS + 1;
    const v = new Int32Array(2 * MOST_EDITS + 3);
    const trace = [];
    for (let d = 0; d <= MOST_EDITS; d++) {
      trace.push(v.slice(off - d - 1, off + d + 2));
      for (let k = -d; k <= d; k += 2) {
        let i = k === -d || (k !== d && v[off + k - 1] < v[off + k + 1]) ? v[off + k + 1] : v[off + k - 1] + 1;
        let j = i - k;
        while (i < n && j < m && x[i] === y[j]) {
          i++;
          j++;
        }
        v[off + k] = i;
        if (i >= n && j >= m) return runsOf(trace, d, x, y);
      }
    }
    return null;
  }

  /** Walk the trace back from the end into runs of kept and changed characters. */
  function runsOf(trace, last, x, y) {
    const steps = []; // '=' kept, '-' deleted, '+' inserted, last first
    let i = x.length,
      j = y.length;
    for (let d = last; d > 0; d--) {
      const v = trace[d];
      const at = (k) => v[k + d + 1];
      const k = i - j;
      const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
      const pk = down ? k + 1 : k - 1;
      const pi = at(pk),
        pj = pi - pk;
      while (i > pi + (down ? 0 : 1) && j > pj + (down ? 1 : 0)) {
        steps.push(['=']);
        i--;
        j--;
      }
      if (down) {
        steps.push(['+', y[pj]]);
        j--;
      } else {
        steps.push(['-']);
        i--;
      }
    }
    while (i > 0 && j > 0) {
      steps.push(['=']);
      i--;
      j--;
    }
    const runs = [];
    for (let s = steps.length - 1; s >= 0; s--) {
      const [kind, ch] = steps[s];
      const last = runs[runs.length - 1];
      if (kind === '=') {
        if (last?.[0] === '=') last[1]++;
        else runs.push(['=', 1]);
      } else {
        const r = last?.[0] === '~' ? last : (runs.push(['~', 0, []]), runs[runs.length - 1]);
        if (kind === '-') r[1]++;
        else r[2].push(ch);
      }
    }
    return runs;
  }

  root.Rebase = { fold, makeRoom, mergeText };
})(typeof globalThis !== 'undefined' ? globalThis : window);

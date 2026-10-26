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

  root.Rebase = { fold, makeRoom };
})(typeof globalThis !== 'undefined' ? globalThis : window);

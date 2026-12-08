/* Atlas — sequences and Present mode.
 *
 * A beat frames a set of cards and optionally reveals content inside them. Beats
 * point at cards, never at coordinates, so moving or rewriting anything reframes
 * correctly instead of leaving a stale slide behind.
 *
 * Where the arrow graph branches, the camera pulls back to frame the fork with
 * all of its branches, walks one, returns to the fork frame, then walks the next.
 * That pull-back and return is what makes a branch legible on video rather than
 * looking like a jump cut.
 */

// ---------------------------------------------------------------- reveal units
//
// Bullet lists stagger by default, because that is what an explainer wants.
// Anything else appears with its card unless it is explicitly marked.

function revealUnits(card) {
  const units = [];
  // Toggles hold components, so reveal has to walk into them.
  const walk = list => {
    for (const k of list) {
      if ((k.kind === 'bullets' || k.kind === 'checklist') && k.reveal !== false) {
        for (let i = 1; i < (k.items || []).length; i++) units.push({ cmpId: k.id, item: i });
      } else if (k.reveal === true) {
        units.push({ cmpId: k.id, item: null });
      }
      if (k.children) walk(k.children);
    }
  };
  walk(card.components);
  return units;
}

// ---------------------------------------------------------------- derivation

/**
 * Flatten the board into an ordered list of stops. A fork becomes a stop that
 * frames the fork point together with its branches, followed by each branch, with
 * a return to the fork frame in between. Flattening keeps navigation a single
 * index while still expressing the shape.
 */
function deriveStops(board) {
  const cards = board.cards;
  if (!cards.length) return [];

  const byId = new Map(cards.map(c => [c.id, c]));
  const children = new Map(cards.map(c => [c.id, []]));
  const indeg = new Map(cards.map(c => [c.id, 0]));

  for (const a of board.arrows || []) {
    if (!children.has(a.from.cardId) || !indeg.has(a.to.cardId)) continue;
    children.get(a.from.cardId).push(a.to.cardId);
    indeg.set(a.to.cardId, indeg.get(a.to.cardId) + 1);
  }

  // Reading order: top to bottom, then left to right, with a tolerance band so a
  // roughly horizontal row reads as one row rather than by exact pixel.
  const band = 120;
  const order = (p, q) => {
    const A = byId.get(p), B = byId.get(q);
    const ra = Math.floor(A.y / band), rb = Math.floor(B.y / band);
    return ra !== rb ? ra - rb : A.x - B.x;
  };
  for (const list of children.values()) list.sort(order);

  const stops = [];
  const seen = new Set();
  const waiting = new Map(indeg);         // parents still to be shown

  const push = (cardIds, extra = {}) =>
    stops.push({ cardIds, reveals: 0, fork: false, ...extra });

  /* A card is ready once every arrow pointing into it has already been shown.
     Without that rule the first branch out of a fork ran straight through the
     rejoin and took the whole rest of the board with it: on a seventeen-card
     board the conclusion landed at stop 15 of 23 and the talk finished on two
     dead-end branches. A rejoin belongs after the branches, not inside the
     first one that happens to reach it. */
  const ready = id => !seen.has(id) && (waiting.get(id) || 0) === 0;

  function emit(id) {
    seen.add(id);
    push([id], { reveals: revealUnits(byId.get(id)).length });
    for (const k of children.get(id) || []) waiting.set(k, (waiting.get(k) || 0) - 1);
  }

  /**
   * Walk from one card as far as the shape allows.
   *
   * `inBranch` marks a walk that is inside one arm of a fork. There it will not
   * step into a card that several arrows point at, because that card is where
   * the arms come back together and it has to wait for its siblings.
   */
  function run(id, inBranch) {
    emit(id);
    for (;;) {
      let kids = (children.get(id) || []).filter(ready);
      if (inBranch) kids = kids.filter(k => (indeg.get(k) || 0) <= 1);
      if (!kids.length) return;

      if (kids.length === 1) { emit(kids[0]); id = kids[0]; continue; }

      // A fork: show the shape of the choice before taking it.
      const forkFrame = [id, ...kids];
      const forkStop = { cardIds: forkFrame, reveals: 0, fork: true, branchStarts: [] };
      stops.push(forkStop);
      kids.forEach((k, i) => {
        forkStop.branchStarts.push(stops.length);
        if (ready(k)) run(k, true);
        if (i < kids.length - 1) {
          push(forkFrame, { fork: true, back: true, branchStarts: forkStop.branchStarts });
        }
      });
      return;                             // the rejoin is picked up below
    }
  }

  const byReadingOrder = cards.map(c => c.id).sort(order);
  /* The arrows are the talk. A loose note sits in the margin the layout keeps
     to the left of the diagram, so reading order alone opened on it. Loose
     cards above the whole diagram (a title, an intro) still lead; the rest
     follow the arrows. */
  const connected = id => (indeg.get(id) || 0) > 0 || (children.get(id) || []).length > 0;
  const top = Math.min(...cards.filter(c => connected(c.id)).map(c => c.y));
  const leads = id => connected(id) || byId.get(id).y + (byId.get(id)._h || 0) <= top;
  while (seen.size < cards.length) {
    let next = byReadingOrder.find(id => ready(id) && leads(id)) ?? byReadingOrder.find(ready);
    if (next == null) {
      // A cycle, or an island nothing points into from outside it. Start with
      // whatever is closest to being ready so the walk can never stall.
      const stuck = byReadingOrder.filter(id => !seen.has(id));
      if (!stuck.length) break;
      next = stuck.reduce((a, b) => ((waiting.get(a) || 0) <= (waiting.get(b) || 0) ? a : b));
      waiting.set(next, 0);
    }
    run(next, false);
  }

  return framed(board, stops);
}

/**
 * A frame is one stop (KOB-105): where the talk first reaches one of its cards, the whole frame is
 * shown under its name, and the stops for its other cards are left out. A stop is the frame's when
 * every card in it is in that frame; a fork that reaches outside the frame stays a fork.
 */
function framed(board, stops) {
  const top = new Set(board.cards.map(c => c.id));
  const frames = framesOf(board)
    .map(f => ({ id: f.id, name: frameName(f), cardIds: [...new Set(memberIds(f))].filter(id => top.has(id)) }))
    .filter(f => f.cardIds.length);
  if (!frames.length) return stops;
  const sets = frames.map(f => ({ f, ids: new Set(f.cardIds) }));
  const frameOf = s => sets.find(({ ids }) => s.cardIds.every(id => ids.has(id)))?.f;
  const out = [], at = [], shown = new Set();
  for (const s of stops) {
    at.push(out.length);
    const f = frameOf(s);
    if (!f) { out.push(s); continue; }
    if (shown.has(f.id)) continue;
    shown.add(f.id);
    // A frame of one card keeps that card's points, one at a time.
    const one = f.cardIds.length === 1 ? board.cards.find(c => c.id === f.cardIds[0]) : null;
    out.push({ cardIds: f.cardIds, reveals: one ? revealUnits(one).length : 0, fork: false, frame: f.id, name: f.name });
  }
  // A fork's branches start where their first stop now is (the next one kept, if theirs was left out).
  for (const s of out) if (s.branchStarts) s.branchStarts = s.branchStarts.map(i => at[i] ?? out.length - 1);
  return out;
}

// ---------------------------------------------------------------- camera glide

const glide = {
  raf: null,
  cancel() { if (this.raf) cancelAnimationFrame(this.raf); this.raf = null; },

  to(target, ms = 620) {
    this.cancel();
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { Object.assign(camera, target); camera.apply(); return; }
    const from = { x: camera.x, y: camera.y, z: camera.z };
    const start = performance.now();
    const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

    const step = () => {
      const t = Math.min((performance.now() - start) / ms, 1);
      const e = ease(t);
      camera.x = from.x + (target.x - from.x) * e;
      camera.y = from.y + (target.y - from.y) * e;
      // Interpolate zoom logarithmically, or the middle of a big zoom lurches.
      camera.z = Math.exp(Math.log(from.z) + (Math.log(target.z) - Math.log(from.z)) * e);
      camera.apply();
      if (t < 1) this.raf = requestAnimationFrame(step); else this.raf = null;
    };
    this.raf = requestAnimationFrame(step);
  },
};

/** Camera that frames these cards, filling the frame without cropping them. A frame's stop frames
 *  the frame, name and all. */
function frameFor(cardIds, box = null) {
  const cards = cardIds.map(id => Atlas.card(id)).filter(Boolean);
  if (!cards.length && !box) return null;
  const x0 = box ? box.x : Math.min(...cards.map(c => c.x));
  const y0 = box ? box.y : Math.min(...cards.map(c => c.y));
  const x1 = box ? box.x + box.w : Math.max(...cards.map(c => c.x + (c._w || 0)));
  const y1 = box ? box.y + box.h : Math.max(...cards.map(c => c.y + (c._h || 0)));
  const w = Math.max(x1 - x0, 1), h = Math.max(y1 - y0, 1);

  // The sidebar covers part of the window while editing and is hidden while
  // presenting, so the usable area is not simply the window.
  const side = document.getElementById('side');
  const sideW = (side && !side.classList.contains('hidden') && !document.body.classList.contains('presenting'))
    ? side.offsetWidth : 0;

  const phone = matchMedia('(pointer: coarse)').matches;
  const padX = phone ? 24 : 120, padY = phone ? 80 : 110;
  const availW = Math.max(innerWidth - sideW - padX * 2, 200);
  const availH = Math.max(innerHeight - padY * 2, 200);
  // No floor: a card taller than the window is shown whole, smaller, rather than cut off.
  const z = Math.min(availW / w, availH / h, 1.8);

  return {
    x: padX + (availW - w * z) / 2 - x0 * z,
    y: padY + (availH - h * z) / 2 - y0 * z,
    z,
  };
}

// ---------------------------------------------------------------- idle
//
// Nothing on screen but the board. A pointer parked over the frame is in the
// recording, and so is the bar in the corner; both come back the moment the
// mouse moves, which is also the moment they are wanted.

const idle = {
  t: null,
  wake() {
    document.body.classList.remove('idle');
    clearTimeout(this.t);
    if (Present.on) this.t = setTimeout(() => document.body.classList.add('idle'), 2400);
  },
  stop() { clearTimeout(this.t); this.t = null; document.body.classList.remove('idle'); },
};

addEventListener('pointermove', () => { if (Present.on) idle.wake(); }, { passive: true, capture: true });
// A finger never hovers: on a phone a tap is what brings the controls back.
addEventListener('pointerdown', () => { if (Present.on) idle.wake(); }, { passive: true, capture: true });

// ---------------------------------------------------------------- controller

const Present = {
  on: false,
  stops: [],
  i: 0,
  revealed: 0,
  seen: new Set(),

  start() {
    if (this.on) return;
    measure();
    this.stops = deriveStops(Atlas.board);
    if (!this.stops.length) { flash('Nothing to present yet'); return; }
    /* Where you were before the camera took over.
     *
     * Presenting is a look at the board, not a move. Leaving it used to drop you
     * wherever the last beat happened to be — some card five thousand points
     * down the board at 180% — and finding your way back to the card you were
     * editing was a job on its own. */
    this.was = { x: camera.x, y: camera.y, z: camera.z, sel: { ...Atlas.sel } };
    this.on = true;
    this.i = 0;
    this.revealed = 0;
    this.seen = new Set();
    Atlas.select(null, null);
    document.body.classList.add('presenting');
    if (window.Bridge) Bridge.tell('presenting', true);
    document.getElementById('presentbar').classList.add('on');
    idle.wake();
    this.apply(false);
  },

  stop() {
    if (!this.on) return;
    pinned = new Set();
    this.on = false;
    glide.cancel();
    idle.stop();
    document.body.classList.remove('presenting');
    if (window.Bridge) Bridge.tell('presenting', false);
    document.getElementById('presentbar').classList.remove('on');
    for (const el of document.querySelectorAll('.card, #frames .frame')) {
      el.classList.remove('dim', 'lift', 'unseen', 'arriving');
    }
    for (const el of document.querySelectorAll('.hidden-unit')) el.classList.remove('hidden-unit');
    // Put back exactly what was there, selection included, before redrawing: the
    // render below is what paints the selection.
    if (this.was) {
      Atlas.sel = this.was.sel;
      camera.x = this.was.x; camera.y = this.was.y; camera.z = this.was.z;
      this.was = null;
    }
    render();
    camera.apply();
  },

  get stop_() { return this.stops[this.i]; },

  /** One key. Reveal in place until the card is complete, then travel. */
  next() {
    const s = this.stop_;
    if (!s) return;
    if (this.revealed < s.reveals) { this.revealed++; this.apply(true); return; }
    if (this.i >= this.stops.length - 1) { flash('End of the board'); return; }
    this.i++; this.revealed = 0;
    this.apply(true);
  },

  prev() {
    if (this.revealed > 0) { this.revealed--; this.apply(true); return; }
    if (this.i === 0) return;
    this.i--;
    this.revealed = this.stops[this.i].reveals;
    this.apply(true);
  },

  /** At a fork, jump straight into a branch instead of taking them in order. */
  branch(n) {
    const s = this.stop_;
    if (!s?.fork || !s.branchStarts?.[n]) return;
    this.i = s.branchStarts[n];
    this.revealed = 0;
    this.apply(true);
  },

  goto(i) {
    this.i = Math.max(0, Math.min(i, this.stops.length - 1));
    this.revealed = 0;
    this.apply(true);
  },

  apply(animate) {
    const s = this.stop_;
    if (!s) return;
    for (const id of s.cardIds) this.seen.add(id);
    // Virtualisation must not unmount the cards the camera is flying towards.
    pinned = new Set(s.cardIds);
    syncMounted();

    const focus = new Set(s.cardIds);
    for (const c of Atlas.board.cards) {
      const el = mountedEls.get(c.id);
      if (!el) continue;
      const isFocus = focus.has(c.id);
      // Cards not yet reached stay out of the picture entirely; ones already
      // covered dim back rather than being cropped at the frame edge.
      el.classList.toggle('unseen', !this.seen.has(c.id));
      el.classList.toggle('dim', this.seen.has(c.id) && !isFocus);
      el.classList.toggle('lift', isFocus);
    }
    // A frame arrives with its first card, and steps back with them.
    for (const f of framesOf()) {
      const el = frameEls.get(f.id);
      if (!el) continue;
      const ids = memberIds(f);
      el.classList.toggle('unseen', !ids.some(id => this.seen.has(id)));
      el.classList.toggle('dim', s.frame !== f.id && !ids.some(id => focus.has(id)));
    }

    // Reveal units inside the focused card.
    for (const el of document.querySelectorAll('.hidden-unit')) el.classList.remove('hidden-unit');
    if (s.cardIds.length === 1) {
      const card = Atlas.card(s.cardIds[0]);
      if (card) {
        const units = revealUnits(card);
        units.forEach((u, idx) => {
          if (idx < this.revealed) return;
          const cmp = document.querySelector(`#${CSS.escape(card.id)} [data-k="${u.cmpId}"]`);
          if (!cmp) return;
          if (u.item == null) cmp.classList.add('hidden-unit');
          else cmp.querySelectorAll('li')[u.item]?.classList.add('hidden-unit');
        });
      }
    }

    const f = frameFor(s.cardIds, s.frame && frameById(s.frame) ? frameBox(frameById(s.frame)) : null);
    if (f) animate ? glide.to(f) : (Object.assign(camera, f), camera.apply());
    // Moving on is worth showing the bar for; it says where in the talk you are.
    idle.wake();
    this.chrome();
  },

  chrome() {
    const s = this.stop_;
    const bar = document.getElementById('presentbar');
    const total = this.stops.length;
    const branches = s?.fork ? (s.branchStarts || []).length : 0;
    bar.innerHTML = `
      <button class="b ico" data-p="prev" aria-label="Previous card" data-tip="Back (←)">‹</button>
      <span class="pcount">${this.i + 1} / ${total}</span>
      <button class="b ico" data-p="next" aria-label="Next card" data-tip="Forward (→)">›</button>
      ${s?.frame ? `<span class="pdot pframe">${esc(s.name)}</span>` : ''}
      ${s?.reveals ? `<span class="pdot">${this.revealed}/${s.reveals} revealed</span>` : ''}
      ${branches ? `<span class="sep"></span><span class="pdot">${s.back ? 'Back at the fork' : 'A fork'}: press ${
        Array.from({ length: branches }, (_, n) => n + 1).join(' or ')} to choose</span>` : ''}
      ${branches ? s.branchStarts.map((_, i) => `<button class="b" data-branch="${i}">Branch ${i + 1}</button>`).join('') : ''}
      <span class="sep"></span>
      <button class="b" data-p="stop" data-tip="Stop presenting (Esc)">Stop</button>`;
    bar.querySelectorAll('[data-branch]').forEach(b => b.onclick = () => this.branch(Number(b.dataset.branch)));
    bar.querySelectorAll('[data-p]').forEach(b => b.onclick = () => {
      const a = b.dataset.p;
      if (a === 'next') this.next(); else if (a === 'prev') this.prev(); else this.stop();
    });
  },
};

// The camera never traps you: grab it at any point and the glide gives way.
addEventListener('pointerdown', () => { if (Present.on) glide.cancel(); }, true);
addEventListener('wheel', () => { if (Present.on) glide.cancel(); }, { passive: true, capture: true });

addEventListener('keydown', e => {
  if (!Present.on) return;
  if (e.target.hasAttribute?.('contenteditable') || e.target.tagName === 'INPUT') return;
  const k = e.key;
  // A focused button (Stop, Previous, Next) takes Enter and Space itself.
  if ((k === ' ' || k === 'Enter') && e.target.closest?.('button, a[href]')) return;
  if (k === 'ArrowRight' || k === ' ' || k === 'PageDown') { e.preventDefault(); Present.next(); }
  else if (k === 'ArrowLeft' || k === 'PageUp') { e.preventDefault(); Present.prev(); }
  else if (k === 'Escape') { e.preventDefault(); Present.stop(); }
  else if (/^[1-9]$/.test(k)) { e.preventDefault(); Present.branch(+k - 1); }
}, true);

window.Present = Present;
window.deriveStops = deriveStops;

// The hub grows this frame to the full screen just after Present starts (and a window can
// be resized any time): frame the current stop again for the size it has now.
addEventListener('resize', () => { if (Present.on) Present.apply(false); });

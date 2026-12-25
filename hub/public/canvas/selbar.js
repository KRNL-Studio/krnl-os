/* The bar over what is selected.
 *
 * The inspector starts closed, so the choices for a card were a panel away: a
 * colour was three clicks and knowing where to look. This bar sits just above
 * the selection with the three choices (colour, border, text size) and what you
 * reach for next (connect, duplicate, delete), and opens the inspector for the
 * rest. It is drawn from the same functions as the inspector, so the two cannot
 * disagree.
 *
 * It lives outside the stage, so the canvas's pointer handling never sees a
 * press on it, and a press does not take focus: the text being written keeps its
 * caret while you change its size. It fades while the board moves under it and
 * comes back where the selection ends up. */
const Selbar = (() => {
  let bar = null, shown = '', queued = 0, moving = false, still = 0;

  const ICON = {
    border: '<svg viewBox="0 0 24 24"><rect x="4.5" y="4.5" width="15" height="15" rx="3"/></svg>',
    connect: '<svg viewBox="0 0 24 24"><circle cx="5" cy="12" r="2"/><path d="M7 12h11M14 8l4 4-4 4"/></svg>',
    duplicate: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/></svg>',
    remove: '<svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 12a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2l1-12M9 7V4h6v3"/></svg>',
    reverse: '<svg viewBox="0 0 24 24"><path d="M4 8h15M15 4l4 4-4 4M20 16H5M9 12l-4 4 4 4"/></svg>',
    zoom: '<svg viewBox="0 0 24 24"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/><rect x="9" y="9" width="6" height="6" rx="1"/></svg>',
    label: '<svg viewBox="0 0 24 24"><path d="M5 7h14M12 7v11M9 18h6"/></svg>',
    inspect: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><path d="M15 4v16"/></svg>',
    frame: '<svg viewBox="0 0 24 24"><path d="M7 3v18M17 3v18M3 7h18M3 17h18"/></svg>',
    comment: '<svg viewBox="0 0 24 24"><path d="M5 5h14a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1h-8l-4 3v-3H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z"/></svg>',
  };

  /** What the bar is for right now: some cards, an arrow, or nothing. On a board you can only view, it is
   *  there to comment on one card, for someone who may. */
  function subject() {
    if (!Atlas.board || document.body.dataset.route !== 'board') return null;
    if (document.body.classList.contains('presenting')) return null;
    if (window.READONLY) {
      const cards = Talk.canComment ? actedOn() : [];
      return cards.length === 1 ? { cards, viewing: true } : null;
    }
    if (Atlas.sel.arrowId) {
      const arrow = (Atlas.board.arrows || []).find(a => a.id === Atlas.sel.arrowId);
      return arrow ? { arrow } : null;
    }
    const cards = actedOn();
    return cards.length ? { cards } : null;
  }

  const button = (attrs, label, inner, pressed) =>
    `<button type="button" ${attrs} aria-label="${attrEsc(label)}" data-tip="${attrEsc(label)}"${
      pressed === undefined ? '' : ` aria-pressed="${pressed}"`}>${inner}</button>`;

  const commentButton = () => button('class="ico" data-comment', 'Comment on this card', ICON.comment);

  function viewingHTML() {
    return `${commentButton()}${button('class="ico" data-zoomsel', `Zoom to selection (${shortcutFor('zoomSelection')})`, ICON.zoom)}`;
  }

  function cardsHTML(cards) {
    const many = cards.length > 1;
    const fills = new Set(cards.map(c => c.chrome.background ? (c.chrome.fill === 'ink' ? 'paper' : c.chrome.fill) : ''));
    const fill = fills.size === 1 ? [...fills][0] : null;
    const border = cards.every(c => c.chrome.border);
    const parts = sizeTargets();
    const sizes = new Set(parts.map(p => textSize(p.cmp)));
    const size = sizes.size === 1 ? [...sizes][0] : null;
    const onePart = !many && Atlas.sk && isTextKind(Atlas.sk.kind);
    return `
      <div class="grp" role="group" aria-label="Colour">${NOTE_COLOURS.map(([f, name]) =>
        button(`class="sw" data-fill="${f}" style="--fill:var(${FILLS[f]})"`, name, '', fill === f)).join('')}</div>
      <span class="sep"></span>
      ${button('class="ico" data-border', 'Border', ICON.border, border)}
      ${parts.length ? `<div class="seg" role="group" aria-label="${onePart ? 'Text size of this part' : 'Text size'}">${TEXT_SIZES.map(([v, short, name]) =>
        button(`data-textsize="${v}"`, `${name} text`, short, size === v)).join('')}</div>` : ''}
      <span class="sep"></span>
      ${many && unconnected(cards).length ? button('class="ico" data-connect', 'Connect in order', ICON.connect) : ''}
      ${many ? '' : button('class="ico" data-connectto', `Connect to another card (${shortcutFor('connect')})`, ICON.connect)}
      ${button('class="ico" data-zoomsel', `Zoom to selection (${shortcutFor('zoomSelection')})`, ICON.zoom)}
      ${cards.some(c => Atlas.board.cards.includes(c)) ? button('class="ico" data-frame', many ? `Frame ${cards.length} cards` : 'Frame this card', ICON.frame) : ''}
      ${!many && Talk.canComment ? commentButton() : ''}
      ${button('class="ico" data-duplicate', many ? `Duplicate ${cards.length} cards` : 'Duplicate card', ICON.duplicate)}
      ${button('class="ico danger" data-remove', many ? `Delete ${cards.length} cards` : 'Delete card', ICON.remove)}
      <span class="sep"></span>
      ${button('class="ico" data-inspect', sidebarHidden() ? 'Open the inspector' : 'Close the inspector', ICON.inspect, !sidebarHidden())}`;
  }

  function arrowHTML() {
    return `
      ${button('class="ico" data-labelarrow', 'Label arrow', ICON.label)}
      ${button('class="ico" data-reverse', 'Reverse arrow', ICON.reverse)}
      ${button('class="ico danger" data-remove', 'Delete arrow', ICON.remove)}`;
  }

  /* Connect in order: the cards in reading order, along whichever way they are
     spread, each to the next unless an arrow already joins them. */
  function inOrder(cards) {
    const xs = cards.map(c => c.x), ys = cards.map(c => c.y);
    const across = Math.max(...xs) - Math.min(...xs) >= Math.max(...ys) - Math.min(...ys);
    return [...cards].sort((a, b) => across ? a.x - b.x || a.y - b.y : a.y - b.y || a.x - b.x);
  }
  function unconnected(cards) {
    const pairs = new Set();
    for (const w of Atlas.board.arrows || []) {
      pairs.add(w.from.cardId + '\n' + w.to.cardId);
      pairs.add(w.to.cardId + '\n' + w.from.cardId);
    }
    const order = inOrder(cards), out = [];
    for (let i = 0; i + 1 < order.length; i++) {
      if (!pairs.has(order[i].id + '\n' + order[i + 1].id)) out.push([order[i].id, order[i + 1].id]);
    }
    return out;
  }

  function act(e) {
    const b = e.target.closest('button');
    if (!b || !bar.contains(b)) return;
    const s = subject();
    if (!s) return;
    if (b.dataset.fill) setFill(b.dataset.fill);
    else if (b.hasAttribute('data-border')) toggleBorder();
    else if (b.dataset.textsize) setTextSize(b.dataset.textsize);
    else if (b.hasAttribute('data-duplicate')) MENU.duplicate();
    else if (b.hasAttribute('data-inspect')) MENU.inspect();
    else if (b.hasAttribute('data-connectto')) MENU.connect();
    else if (b.hasAttribute('data-zoomsel')) MENU.zoomSelection();
    else if (b.hasAttribute('data-frame')) MENU.frame();
    else if (b.hasAttribute('data-comment')) MENU.comment();
    else if (b.hasAttribute('data-remove')) {
      if (s.arrow) Atlas.apply({ type: 'deleteArrow', arrowId: s.arrow.id });
      else deleteCards(s.cards);
    } else if (b.hasAttribute('data-connect')) {
      const pairs = unconnected(s.cards);
      if (!pairs.length) return;
      Atlas.apply({ type: 'batch', ops: pairs.map(([from, to]) =>
        ({ type: 'createArrow', arrow: { id: nid('a'), from: { cardId: from }, to: { cardId: to } } })) },
      { label: pairs.length === 1 ? 'Connect cards' : `Connect ${pairs.length + 1} cards` });
    } else if (b.hasAttribute('data-reverse')) MENU.reverseArrow();
    else if (b.hasAttribute('data-labelarrow')) MENU.labelArrow();
  }

  /* Where the selection is on screen. A card on the board is placed from the model
     and the camera, so the bar goes where a card is heading rather than where its
     glide has got to; a card inside another, and an arrow, are read off the page. */
  function rectOf(s) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = r => { x0 = Math.min(x0, r.left); y0 = Math.min(y0, r.top); x1 = Math.max(x1, r.right); y1 = Math.max(y1, r.bottom); };
    if (s.arrow) {
      const el = document.querySelector(`#wires [data-arrow="${CSS.escape(s.arrow.id)}"]`);
      if (el) add(el.getBoundingClientRect());
    } else {
      for (const c of s.cards) {
        if (Atlas.board.cards.includes(c) && c._w) {
          const z = camera.z;
          add({ left: c.x * z + camera.x, top: c.y * z + camera.y,
                right: (c.x + c._w) * z + camera.x, bottom: (c.y + (c._h || 0)) * z + camera.y });
        } else {
          const el = document.querySelector(`#viewport [data-c="${CSS.escape(c.id)}"]`);
          if (el) add(el.getBoundingClientRect());
        }
      }
    }
    return x0 === Infinity ? null : { left: x0, top: y0, right: x1, bottom: y1 };
  }

  /* The top of the bars at the foot of the window (the tool bar and the view bar) over the columns from x0 to x1:
     what is drawn lower is under them. */
  function footTop(x0, x1) {
    let top = innerHeight;
    for (const id of ['tools', 'status']) {
      const el = document.getElementById(id);
      const b = el && el.getClientRects().length ? el.getBoundingClientRect() : null;
      if (b && b.width && b.left < x1 && x0 < b.right) top = Math.min(top, b.top);
    }
    return top;
  }

  // Keep the row's position out of the cached card markup. Moving it must not replace a draft input.
  let raisedAdder = null;

  /* The row that adds a part hangs below a selected card. Where it would be under the bars at the foot of the
     window, it goes above the card instead, when there is room there: that row is how a part is added, so it is
     never left where it cannot be pressed. Returns the row when it is above the card, for this bar to clear. */
  function placeAdder(s) {
    // While the board moves under it the row stays where it was: it is placed again once the board stops.
    if (moving) return null;
    const id = s?.cards?.length === 1 ? s.cards[0].id : null;
    const adder = id ? cardElement(id)?.querySelector(':scope > .adder') : null;
    const r = adder?.getBoundingClientRect();
    let up = false;
    if (r && r.height) {
      const card = adder.parentElement.getBoundingClientRect();
      const gap = 8 * camera.z;
      // Above, it needs room for itself and for this bar over it, or the bar would fall to the foot of the window.
      const room = card.top - gap - r.height - bar.offsetHeight - 10;
      up = card.bottom + gap + r.height > footTop(r.left, r.right) - 8 && room >= 8;
    }
    const above = up ? adder : null;
    if (raisedAdder !== above) {
      raisedAdder?.classList.remove('up');
      above?.classList.add('up');
      raisedAdder = above;
    }
    return above;
  }

  function place() {
    queued = 0;
    const s = subject();
    const left = railInset() + 8;
    const right = innerWidth - (sidebarHidden() ? 8 : document.getElementById('side').offsetWidth + 8);
    // On a short touch screen the first row can sit behind the inspector toggle, 12px from the edge.
    const landscape = matchMedia('(pointer: coarse) and (orientation: landscape)').matches;
    const barRight = landscape ? right - document.getElementById('toggleSide').offsetWidth - 12 : right;
    bar.style.maxWidth = landscape ? `${barRight - left}px` : '';
    const above = placeAdder(s);
    const r = s && !moving ? rectOf(s) : null;
    if (!r || r.bottom < 0 || r.top > innerHeight || r.right < left || r.left > right) {
      bar.classList.remove('on');
      return;
    }
    const w = bar.offsetWidth, h = bar.offsetHeight, gap = 10;
    // Over the card, and over the row that adds a part when that is above it.
    let top = Math.min(r.top, above ? above.getBoundingClientRect().top : r.top) - h - gap;
    if (top < 8) {
      // No room above: go below, clear of the "add a part" row a selected card shows.
      // Read off the page, so it is as tall as the zoom makes it.
      const adder = s.cards?.length === 1 ? cardElement(s.cards[0].id)?.querySelector(':scope > .adder') : null;
      const below = Math.max(r.bottom, adder ? adder.getBoundingClientRect().bottom : r.bottom);
      top = Math.min(below + gap, innerHeight - h - 8);
    }
    const x = Math.min(Math.max((r.left + r.right) / 2 - w / 2, left), Math.max(left, barRight - w));
    top = Math.min(top, footTop(x, x + w) - gap - h);
    bar.style.transform = `translate(${Math.round(x)}px, ${Math.round(Math.max(8, top))}px)`;
    bar.classList.add('on');
  }

  function schedule() { if (!queued) queued = requestAnimationFrame(place); }

  /** Redraw the bar for the current selection. drawSidebar calls this after every change. */
  function update() {
    if (!bar) return;
    const s = subject();
    const html = !s ? '' : s.arrow ? arrowHTML() : s.viewing ? viewingHTML() : cardsHTML(s.cards);
    if (html !== shown) {
      // Rebuilding would drop the focus of someone working the bar from the keyboard.
      const focused = document.activeElement && bar.contains(document.activeElement)
        ? document.activeElement.getAttribute('aria-label') : null;
      bar.innerHTML = html;
      shown = html;
      bar.setAttribute('aria-label', s?.arrow ? 'Arrow' : s?.cards.length > 1 ? `${s.cards.length} cards` : 'Card');
      if (focused) [...bar.querySelectorAll('button')].find(b => b.getAttribute('aria-label') === focused)?.focus();
    }
    if (!s) { placeAdder(null); bar.classList.remove('on'); return; }
    schedule();
  }

  function setMoving(on) {
    if (moving === on) return;
    moving = on;
    if (on) bar.classList.remove('on'); else schedule();
  }

  function mount() {
    bar = document.createElement('div');
    bar.id = 'selbar';
    bar.setAttribute('role', 'toolbar');
    document.body.appendChild(bar);
    // A press keeps the caret where it is; the click does the work.
    bar.addEventListener('pointerdown', e => e.preventDefault());
    // A finger selects a card as it lifts, so the bar can open right under it before the browser sends the click. That
    // click belongs to the card. A keyboard or a screen reader clicks with no press at all (detail 0).
    let elsewhere = false;
    addEventListener('pointerdown', e => { elsewhere = !bar.contains(e.target); }, true);
    bar.addEventListener('click', e => { if (!e.detail || !elsewhere) act(e); });
    addEventListener('click', () => { elsewhere = false; });
    // Enter and Space press the focused button (the canvas leaves a focused control's
    // keys alone); Escape lets go of the selection and the bar with it.
    bar.addEventListener('keydown', e => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      document.activeElement.blur();
      Atlas.select(null);
    });

    // Panning, zooming and dragging move the board under the bar: it steps aside and comes back.
    const stage = document.getElementById('stage');
    let down = null;
    stage.addEventListener('pointerdown', e => { down = { x: e.clientX, y: e.clientY }; }, true);
    addEventListener('pointermove', e => {
      if (down && e.buttons && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 3) setMoving(true);
    }, true);
    const release = () => { down = null; setMoving(false); };
    addEventListener('pointerup', release, true);
    addEventListener('pointercancel', release, true);
    stage.addEventListener('wheel', () => {
      setMoving(true);
      clearTimeout(still);
      still = setTimeout(() => setMoving(false), 180);
    }, { passive: true });

    // The camera moves the canvas; Fit, zoom keys and Present move it without a pointer.
    const moves = new MutationObserver(schedule);
    moves.observe(document.getElementById('pan'), { attributes: true, attributeFilter: ['style'] });
    moves.observe(document.getElementById('viewport'), { attributes: true, attributeFilter: ['style'] });
    new MutationObserver(update).observe(document.body, { attributes: true, attributeFilter: ['class', 'data-route'] });
    addEventListener('resize', schedule);
    // The inspector opening, closing or changing width moves the edge the bar keeps clear of.
    const sizes = new ResizeObserver(schedule);
    for (const el of document.querySelectorAll('#side, #tools, #status')) sizes.observe(el);
    update();
  }

  return { mount, update };
})();

Selbar.mount();

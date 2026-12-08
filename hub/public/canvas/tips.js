/* Hints over the board's controls, drawn like the app's Hint (docs/design/kernel-ui-spec.md 3.12).

   A control names itself with `data-tip`, never `title`: a title is slow, unstyled and clipped by nothing
   the board controls. A key in brackets at the end ("Zoom in (⌘ =)") shows as key caps. One element serves
   every hint, so a hint over the inspector is not cut off by its scrolling body. It waits 500 ms, and a
   second hint within 300 ms of the last shows at once. Touch never shows one. */
const Tips = (() => {
  const WAIT = 500, GRACE = 300, GAP = 8, EDGE = 8;
  let el = null, at = null, timer = 0, hiddenAt = 0;

  function box() {
    if (!el) {
      el = document.createElement('div');
      el.id = 'tip';
      el.setAttribute('aria-hidden', 'true');
      document.body.appendChild(el);
    }
    return el;
  }

  /** "Zoom in (⌘ =)" as the words and the keys. */
  function parse(text) {
    const m = /^(.*?)\s*\(([^()]+)\)$/.exec(text);
    if (!m || !/^(?:[⌘⇧⌥⌃↩←→↑↓=\\−?A-Z0-9+ -]|Esc|esc|Ctrl|Shift|Alt)+$/.test(m[2])) return { words: text, keys: [] };
    // "⇧ ⌘ Z" on a Mac, "Shift+Ctrl+Z" elsewhere; a lone "+" or "−" is a key of its own.
    const keys = m[2].length > 1 && m[2].includes('+') ? m[2].split('+').filter(Boolean) : m[2].split(' ').filter(Boolean);
    return { words: m[1], keys: keys.map((k) => (k === 'esc' ? 'Esc' : k)) };
  }

  function place(target) {
    const t = box();
    const r = target.getBoundingClientRect();
    const w = t.offsetWidth, h = t.offsetHeight;
    // Above what sits in the lower half of the window, below what sits in the upper half.
    const above = r.top + r.height / 2 > innerHeight / 2;
    const top = above ? r.top - h - GAP : r.bottom + GAP;
    const left = Math.min(Math.max(EDGE, r.left + r.width / 2 - w / 2), innerWidth - w - EDGE);
    t.style.transform = `translate(${Math.round(left)}px, ${Math.round(Math.max(EDGE, top))}px)`;
  }

  function show(target) {
    const text = target.dataset.tip;
    if (!text || !target.isConnected) return;
    const { words, keys } = parse(text);
    const t = box();
    t.textContent = words;
    for (const k of keys) {
      const cap = document.createElement('kbd');
      cap.textContent = k;
      t.appendChild(cap);
    }
    at = target;
    t.classList.add('on');
    place(target);
  }

  function hide() {
    clearTimeout(timer);
    timer = 0;
    if (at) hiddenAt = performance.now();
    at = null;
    el?.classList.remove('on');
  }

  function soon(target) {
    clearTimeout(timer);
    if (performance.now() - hiddenAt < GRACE) show(target);
    else timer = setTimeout(() => show(target), WAIT);
  }

  document.addEventListener('pointerover', (e) => {
    if (e.pointerType === 'touch') return;
    const target = e.target.closest?.('[data-tip]');
    if (target === at) return;
    if (at) hide();
    if (target && !target.disabled) soon(target);
  });
  document.addEventListener('pointerout', (e) => {
    const target = e.target.closest?.('[data-tip]');
    if (!target || target.contains(e.relatedTarget)) return;
    hide();
  });
  // A keyboard user gets the hint as the focus arrives; a click or a key press puts it away.
  document.addEventListener('focusin', (e) => {
    const target = e.target.closest?.('[data-tip]');
    if (target && target.matches(':focus-visible')) show(target);
  });
  document.addEventListener('focusout', hide);
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('keydown', hide, true);
  addEventListener('wheel', hide, { passive: true });
  addEventListener('blur', hide);

  return { hide, parse };
})();
window.Tips = Tips;

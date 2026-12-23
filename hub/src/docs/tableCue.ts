/**
 * A wide table scrolls sideways inside its own box. While there is more to see, the far edge
 * fades and an arrow shows there (see editor.css). In a right-to-left table the far edge is the
 * left one: the box starts scrolled to the right and its scrollLeft runs from 0 down to a
 * negative number, so the room left is measured from its size either way.
 */
export function overflowState(box: { scrollWidth: number; clientWidth: number; scrollLeft: number }, direction: string) {
  const more = box.scrollWidth - box.clientWidth - Math.abs(box.scrollLeft) > 4;
  return { more, dir: direction === 'rtl' ? 'rtl' : 'ltr' } as const;
}

/** Sets data-more and data-dir on a table's scrolling box, writing only what changed. */
export function markOverflow(table: HTMLElement) {
  const { more, dir } = overflowState(table, getComputedStyle(table).direction);
  const value = more ? 'true' : 'false';
  if (table.dataset.more !== value) table.dataset.more = value;
  if (table.dataset.dir !== dir) table.dataset.dir = dir;
}

/**
 * Keeps the mark right on every table it is given, as each one scrolls or changes size. Nothing is measured until the
 * browser says a table has its size, so writing a page full of tables never waits for a layout.
 */
export function tableCues() {
  const known = new WeakSet<HTMLElement>();
  const until = new AbortController();
  const sizes = new ResizeObserver((changed) => {
    for (const box of new Set(changed.map(({ target }) => target.closest<HTMLElement>('.tableWrapper')))) if (box) markOverflow(box);
  });
  return {
    watch(root: ParentNode) {
      for (const box of root.querySelectorAll<HTMLElement>('.tableWrapper')) {
        if (known.has(box)) continue;
        known.add(box);
        box.addEventListener('scroll', () => markOverflow(box), { passive: true, signal: until.signal });
        sizes.observe(box);
        if (box.firstElementChild) sizes.observe(box.firstElementChild);
      }
    },
    stop() {
      until.abort();
      sizes.disconnect();
    },
  };
}

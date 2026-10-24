/**
 * Show an element inside the box that scrolls round it, the way scrollIntoView({ block: 'nearest',
 * inline: 'nearest' }) would, without making it where the next Tab starts.
 *
 * Chrome moves the keyboard's starting point to whatever scrollIntoView scrolled to. A page that showed
 * its own place in the navigation that way (the Settings tab, the sidebar row of a page in a folder) sent
 * the first Tab past the skip link and the header. Use this for what a page reveals by itself; use
 * scrollIntoView or glideIntoView (src/lib/motion.ts) where the person asked to go somewhere.
 *
 * `pad` keeps that much room between the element and the box's edge, as scroll-padding does.
 */
export function reveal(element: Element | null | undefined, pad = 0) {
  if (!element) return;
  for (let box = element.parentElement; box; box = box.parentElement) {
    const style = getComputedStyle(box);
    const x = /auto|scroll/.test(style.overflowX) && box.scrollWidth > box.clientWidth;
    const y = /auto|scroll/.test(style.overflowY) && box.scrollHeight > box.clientHeight;
    if (!x && !y) continue;
    const e = element.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    if (x) box.scrollLeft += nearest(e.left, e.right, b.left + pad, b.right - pad);
    if (y) box.scrollTop += nearest(e.top, e.bottom, b.top + pad, b.bottom - pad);
    return;
  }
}

/** How far to scroll so [start, end] sits inside [from, to], moving as little as possible. */
function nearest(start: number, end: number, from: number, to: number) {
  if (start < from) return start - from;
  if (end > to) return Math.min(end - to, start - from);
  return 0;
}

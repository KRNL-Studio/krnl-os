/** The box that scrolls `el`: the nearest one above it that can, or the page itself. */
export function scrollerOf(el: Element): HTMLElement {
  for (let up = el.parentElement; up; up = up.parentElement) if (/auto|scroll/.test(getComputedStyle(up).overflowY)) return up;
  return document.documentElement;
}

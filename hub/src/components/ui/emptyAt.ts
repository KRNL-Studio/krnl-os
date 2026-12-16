/**
 * How far below the top of the panel's content an element starts, scrolled or not. A full-panel Empty writes it
 * into `--empty-at`, from which states.css puts the line at the same height in every panel (spec 3.14).
 */
export function offsetInPanel(el: DOMRect, panel: DOMRect, scrollTop: number): number {
  return Math.max(0, Math.round(el.top - panel.top + scrollTop));
}

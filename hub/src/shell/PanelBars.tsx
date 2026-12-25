import { useLayoutEffect, useRef } from 'react';

/** The panel property that holds how tall the bars over the page are, in CSS px (src/index.css, src/mobile.css). */
export const PANEL_BARS = '--panel-bars';

/**
 * Where the bars across the top of the panel end and the page starts. The bars (offline, the core not answering, a
 * workspace waiting to be deleted, the phone's drag strip) sit in the panel above the page. A page that fills the
 * panel (chat, an issue, a board) is `--shell-h` tall, so this marker, placed after the last bar, sets
 * `--panel-bars` on the panel to how far down it sits, and `--shell-h` leaves that room out. Without it a bar pushed
 * the page down by its own height and cut off the composer at the panel's foot.
 *
 * It measures whatever comes before it, so a bar added above it later is counted with no change here. Only the part of the
 * panel that a poster shows through is not a bar (src/shell/project-cover.css): --cover has it already.
 */
export function PanelBarsEnd() {
  const marker = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const end = marker.current;
    const panel = end?.parentElement;
    if (!end || !panel) return;
    const watched = new Set<Element>();
    const measure = () => {
      // The height of everything above the marker, from the panel's own top whether it is scrolled or not. Read to the
      // fraction (offsetTop is a whole number) and rounded up: a bar 32.4 px tall rounded down left the page a
      // fraction too tall for the panel, and a second scroll bar showed.
      const gap = panel.querySelector(':scope > .cover-gap');
      const start = gap ? gap.getBoundingClientRect().bottom : panel.getBoundingClientRect().top + panel.clientTop - panel.scrollTop;
      const top = Math.max(0, Math.ceil(end.getBoundingClientRect().top - start));
      if (top) panel.style.setProperty(PANEL_BARS, `${top}px`);
      else panel.style.removeProperty(PANEL_BARS);
    };
    const sized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    // The panel's children also change whenever a page opens. The bars are the same then, and measuring would lay the new page out
    // before its time, so only a bar that has come or gone counts.
    const look = () => {
      const bars = new Set<Element>();
      for (let el = end.previousElementSibling; el; el = el.previousElementSibling) bars.add(el);
      const gone = [...watched].filter((el) => !bars.has(el));
      const come = [...bars].filter((el) => !watched.has(el));
      for (const el of gone) {
        sized?.unobserve(el);
        watched.delete(el);
      }
      // Each is watched for a change of height (a line that wraps on a narrow window). One that has come is measured by that too,
      // when the page has been laid out and not before.
      for (const el of come) {
        sized?.observe(el);
        watched.add(el);
      }
      if (gone.length || !sized) measure();
    };
    const children = new MutationObserver(look);
    children.observe(panel, { childList: true });
    look();
    return () => {
      children.disconnect();
      sized?.disconnect();
      panel.style.removeProperty(PANEL_BARS);
    };
  }, []);
  return <div ref={marker} data-slot="panel-bars-end" aria-hidden className="h-0 shrink-0" />;
}

import { useLayoutEffect, useState } from 'react';

/** The scroll position that shows a tab inside a scrolling strip, moving the strip as little as it can. */
export function scrollToShow(
  strip: { scrollLeft: number; clientWidth: number },
  tab: { left: number; width: number },
): number {
  if (tab.left < strip.scrollLeft) return tab.left;
  const end = tab.left + tab.width;
  if (end > strip.scrollLeft + strip.clientWidth) return end - strip.clientWidth;
  return strip.scrollLeft;
}

/**
 * Keeps the selected view tab in sight when the tabs scroll, as they do in a linked view or on a phone. It sets the
 * strip's own scroll, so the page never moves. Returns a callback ref for the tab list.
 */
export function useSelectedTabInView<T extends HTMLElement>(selected: string | undefined) {
  const [strip, setStrip] = useState<T | null>(null);
  useLayoutEffect(() => {
    if (!strip) return;
    const show = () => {
      const tab = strip.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (!tab) return;
      const left = tab.getBoundingClientRect().left - strip.getBoundingClientRect().left + strip.scrollLeft;
      strip.scrollTo({ left: scrollToShow(strip, { left, width: tab.offsetWidth }) });
    };
    show();
    const observer = new ResizeObserver(show);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [strip, selected]);
  return setStrip;
}

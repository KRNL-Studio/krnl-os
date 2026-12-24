import { useLayoutEffect, useRef, useState, type RefObject } from 'react';

/* The sheet under a poster rises over it as the panel scrolls (project-cover.css). The browser moves it. All that is done here is to
   say when the poster should make way, which is once on the way up and once on the way back. */

/** How far the sheet has risen when the poster folds, and how near it is again when the poster opens. The tabs stand 18 px clear of it. */
const AWAY = 12;
const BACK = 4;

/** The panel that a cover stands over. */
export const panelUnder = (cover: HTMLElement | null) => cover?.nextElementSibling?.querySelector<HTMLElement>(':scope > main') ?? null;

/** Whether the poster has made way, and how far the panel has scrolled. While `held` the poster stays. */
export function useRise(ref: RefObject<HTMLElement | null>, on: boolean, held: boolean) {
  const [raised, setRaised] = useState(false);
  const risen = useRef(0);
  useLayoutEffect(() => {
    const cover = ref.current;
    const panel = panelUnder(cover);
    if (!on || !cover || !panel) return;
    // Every page is in this one panel. A poster is there to be seen when its page opens, and the next page starts at its top as well.
    risen.current = 0;
    if (panel.scrollTop) panel.scrollTop = 0;
    const scrolled = () => {
      const top = (risen.current = panel.scrollTop);
      setRaised((was) => top > (was ? BACK : AWAY));
    };
    // The names and tabs on the cover are not in the panel. Over them the wheel turns it all the same.
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey) panel.scrollTop += e.deltaY * (e.deltaMode ? 16 : 1);
    };
    panel.addEventListener('scroll', scrolled, { passive: true });
    cover.addEventListener('wheel', wheel, { passive: true });
    return () => {
      panel.removeEventListener('scroll', scrolled);
      cover.removeEventListener('wheel', wheel);
      if (risen.current) panel.scrollTop = 0;
      setRaised(false);
    };
  }, [ref, on]);
  useLayoutEffect(() => {
    const panel = panelUnder(ref.current);
    if (held && panel && risen.current) panel.scrollTop = 0;
  }, [ref, held]);
  return { raised: on && raised && !held, risen };
}

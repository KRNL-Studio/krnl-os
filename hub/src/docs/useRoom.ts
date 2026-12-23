import { useLayoutEffect, useState } from 'react';

/** What a document's own space has room for: the text alone, a panel beside it, or the headings in its margin too. */
export type Room = 'text' | 'panel' | 'margin';
const PANEL = 960;
/** The text (828) and 208 on each side of it. */
export const MARGIN = 1244;

const roomIn = (width: number): Room => (width >= MARGIN ? 'margin' : width >= PANEL ? 'panel' : 'text');

export function useRoom(el: HTMLElement | null): Room {
  const [room, setRoom] = useState<Room>('text');
  useLayoutEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    setRoom(roomIn(el.clientWidth));
    const size = new ResizeObserver(([entry]) => setRoom(roomIn(entry.contentRect.width)));
    size.observe(el);
    return () => size.disconnect();
  }, [el]);
  return room;
}

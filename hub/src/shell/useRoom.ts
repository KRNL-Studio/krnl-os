import { useEffect, type RefObject } from 'react';
import { ask, type Room } from '@/world/stage';

/** Tell the print where the name on a cover ends and, in a band, where the tabs begin. It never shows under the words. */
export function useRoom(ref: RefObject<HTMLElement | null>, on: boolean, tall: boolean) {
  useEffect(() => {
    const cover = ref.current;
    if (!cover || !on) return;
    const wish = ask({});
    let room: Room | undefined;
    // An observer is told once the page is laid out, so nothing here makes the browser do it twice.
    const sizes = new ResizeObserver(() => {
      // The sheet covers more and more of the print from here. It stays as it was, so nothing is drawn again.
      if (cover.hasAttribute('data-raised')) return;
      const [name, tabs] = ['name', 'tabs'].map((part) => cover.querySelector<HTMLElement>(`[data-fold="${part}"]`));
      if (!name) return;
      const { left, width } = cover.getBoundingClientRect();
      const next: Room = [left + name.offsetLeft + name.offsetWidth, left + (tabs?.offsetLeft ?? width)];
      if (room?.[0] !== next[0] || room[1] !== next[1]) wish.change({ room: (room = next) });
    });
    sizes.observe(cover);
    for (const part of cover.querySelectorAll('[data-fold]')) sizes.observe(part);
    return () => {
      sizes.disconnect();
      wish.drop();
    };
    // The poster's name is another element than the band's.
  }, [ref, on, tall]);
}

import { useRef, type TouchEvent } from 'react';

/** A finger that goes left across a row, which opens the row's menu on a phone. A scroll is not one. */
export function useSwipeLeft(onSwipe: (e: TouchEvent<HTMLElement>) => void) {
  const from = useRef<{ x: number; y: number } | null>(null);
  return {
    onTouchStart(e: TouchEvent<HTMLElement>) {
      const t = e.touches[0];
      from.current = e.touches.length === 1 ? { x: t.clientX, y: t.clientY } : null;
    },
    onTouchEnd(e: TouchEvent<HTMLElement>) {
      const start = from.current;
      from.current = null;
      const t = e.changedTouches[0];
      if (!start || !t) return;
      const distance = start.x - t.clientX;
      if (distance >= 44 && distance > Math.abs(t.clientY - start.y) * 2) onSwipe(e);
    },
  };
}

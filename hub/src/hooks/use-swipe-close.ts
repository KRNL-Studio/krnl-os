import { useRef, type TouchEvent } from 'react';

/** Dismiss from a sheet's edge or heading, so scrolling its content stays unambiguous. */
export function useSwipeClose(side: 'left' | 'right' | 'top' | 'bottom') {
  const start = useRef<{ x: number; y: number } | null>(null);
  return {
    onTouchStart(e: TouchEvent<HTMLElement>) {
      start.current = null;
      if (e.touches.length !== 1) return;
      const touch = e.touches[0];
      const target = e.target as HTMLElement;
      if (!touch || target.closest('button, input, textarea, select, [contenteditable="true"]')) return;
      const rect = e.currentTarget.getBoundingClientRect();
      if (touch.clientY - rect.top < 64 || touch.clientX - rect.left < 24 || rect.right - touch.clientX < 24 || target.closest('[data-sheet-handle]')) {
        start.current = { x: touch.clientX, y: touch.clientY };
      }
    },
    onTouchEnd(e: TouchEvent<HTMLElement>) {
      const touch = e.changedTouches[0];
      const from = start.current;
      start.current = null;
      if (!touch || !from) return;
      const dx = touch.clientX - from.x, dy = touch.clientY - from.y;
      const dismiss = side === 'left' ? dx < -72 && Math.abs(dy) < 40
        : side === 'right' ? dx > 72 && Math.abs(dy) < 40
        : side === 'top' ? dy < -72 && Math.abs(dx) < 40
        : dy > 72 && Math.abs(dx) < 40;
      if (dismiss) e.currentTarget.querySelector<HTMLButtonElement>('[data-slot="sheet-close"], [data-slot="dialog-close"], [data-sheet-dismiss]')?.click();
    },
    onTouchCancel() { start.current = null; },
  };
}

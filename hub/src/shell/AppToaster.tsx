import { useEffect } from 'react';
import { Toaster } from '@/components/ui/sonner';
import { useIsMobile } from '@/hooks/use-mobile';
import { TOAST_CLEAR, TOAST_EDGE, toastBottom } from './toastRoom';

/** Sonner's live region, which is always there; its toasts slide in and out over 0.4s. */
const region = () => document.querySelector('section[aria-live][data-react-aria-top-layer]') ?? document.body;
const liveToasts = (within: Element) => [
  ...within.querySelectorAll<HTMLElement>('[data-sonner-toast]:not([data-removed="true"])'),
];
/** Sonner's gap between toasts, of which a collapsed stack shows a strip per toast behind the front one. */
const STACK_GAP = 14;

/**
 * Toasts sit bottom right on a computer, risen above any box marked `data-toast-clear` they would cover, such as a
 * composer with Send at its right end or a dialog's footer (src/shell/toastRoom.ts): `--toast-bottom` says how high.
 * On a phone a dialog is a bottom sheet with its main button at the bottom, so toasts go to the top there, and
 * `--toast-room` says how far down they reach: an open dialog or full-height sheet keeps below it (src/mobile.css), so
 * no toast covers a button in it (KOB-118).
 */
export function AppToaster() {
  const phone = useIsMobile();
  useEffect(() => {
    const root = document.documentElement;
    if (phone) return;
    const within = region();
    let frame = 0;
    const watched = new Set<Element>();
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => later());
    // While a toast shows, a box can arrive under it or move without changing size (a page opening, a row added
    // above a composer), so the page itself is watched then.
    const page = new MutationObserver(() => later());
    const forget = () => {
      for (const box of watched) resized?.unobserve(box);
      watched.clear();
      page.disconnect();
    };
    const place = () => {
      if (!within.querySelector('[data-sonner-toast]')) {
        root.style.removeProperty('--toast-bottom');
        forget();
        return;
      }
      const toasts = liveToasts(within);
      // A toast on its way out keeps the room it had until it has gone, so it never fades out on top of the box.
      if (!toasts.length) return;
      page.observe(document.body, { childList: true, subtree: true });
      // A collapsed stack shows the front toast and a strip of up to two behind it.
      const band = Math.max(...toasts.map((t) => t.offsetHeight)) + STACK_GAP * (Math.min(toasts.length, 3) - 1);
      const boxes = [...document.querySelectorAll(TOAST_CLEAR)];
      for (const box of watched) {
        if (boxes.includes(box)) continue;
        watched.delete(box);
        resized?.unobserve(box);
      }
      for (const box of boxes) {
        if (watched.has(box)) continue;
        watched.add(box);
        resized?.observe(box);
      }
      const bottom = toastBottom(
        { width: window.innerWidth, height: window.innerHeight },
        boxes.map((b) => b.getBoundingClientRect()),
        band,
      );
      if (bottom === TOAST_EDGE) root.style.removeProperty('--toast-bottom');
      else root.style.setProperty('--toast-bottom', `${Math.ceil(bottom)}px`);
    };
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    // A new toast is placed before it is painted: a mutation is handled before the next frame.
    const watch = new MutationObserver(place);
    watch.observe(within, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-removed'] });
    // The box moves under a toast that is already showing as the page scrolls or the window changes size.
    window.addEventListener('scroll', later, { capture: true, passive: true });
    window.addEventListener('resize', later);
    place();
    return () => {
      watch.disconnect();
      page.disconnect();
      resized?.disconnect();
      window.removeEventListener('scroll', later, { capture: true });
      window.removeEventListener('resize', later);
      cancelAnimationFrame(frame);
      root.style.removeProperty('--toast-bottom');
    };
  }, [phone]);
  useEffect(() => {
    const root = document.documentElement;
    if (!phone) {
      root.style.removeProperty('--toast-room');
      return;
    }
    const within = region();
    let frame = 0;
    let settle = 0;
    const read = () => {
      const bottom = Math.max(0, ...liveToasts(within).map((t) => t.getBoundingClientRect().bottom));
      root.style.setProperty('--toast-room', `${Math.ceil(bottom)}px`);
    };
    // Each change is measured at once and again when the slide has ended.
    const measure = () => {
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      frame = requestAnimationFrame(read);
      settle = window.setTimeout(read, 450);
    };
    const watch = new MutationObserver(measure);
    watch.observe(within, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['data-mounted', 'data-removed', 'data-expanded'],
    });
    measure();
    return () => {
      watch.disconnect();
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      root.style.removeProperty('--toast-room');
    };
  }, [phone]);
  return phone ? (
    <Toaster position="top-center" />
  ) : (
    <Toaster position="bottom-right" offset={{ bottom: `var(--toast-bottom, ${TOAST_EDGE}px)` }} />
  );
}

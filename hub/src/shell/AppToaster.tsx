import { useEffect } from 'react';
import { Toaster } from '@/components/ui/sonner';
import { useIsMobile } from '@/hooks/use-mobile';
import { listenForAppNotices } from '@/shell/appNotices';

/**
 * Toasts sit bottom right on a computer. On a phone a dialog is a bottom sheet with its main button at the bottom,
 * so toasts go to the top there, and `--toast-room` says how far down they reach: an open dialog or full-height sheet
 * keeps below it (src/mobile.css), so no toast covers a button in it (KOB-118).
 */
export function AppToaster() {
  const phone = useIsMobile();
  // The desktop app's own words for this window, such as a link it held back (src/shell/appNotices.ts).
  useEffect(() => listenForAppNotices(), []);
  useEffect(() => {
    const root = document.documentElement;
    if (!phone) {
      root.style.removeProperty('--toast-room');
      return;
    }
    // Sonner's live region is always there; its toasts slide in and out over 0.4s, so each change is measured at
    // once and again when the slide has ended.
    const region = document.querySelector('section[aria-live][data-react-aria-top-layer]') ?? document.body;
    let frame = 0;
    let settle = 0;
    const read = () => {
      const toasts = [...region.querySelectorAll<HTMLElement>('[data-sonner-toast]:not([data-removed="true"])')];
      const bottom = Math.max(0, ...toasts.map((t) => t.getBoundingClientRect().bottom));
      root.style.setProperty('--toast-room', `${Math.ceil(bottom)}px`);
    };
    const measure = () => {
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      frame = requestAnimationFrame(read);
      settle = window.setTimeout(read, 450);
    };
    const watch = new MutationObserver(measure);
    watch.observe(region, {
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
  return <Toaster position={phone ? 'top-center' : 'bottom-right'} />;
}

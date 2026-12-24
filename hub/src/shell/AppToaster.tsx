import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { toast, useSonner, type ToastT } from 'sonner';
import { Button } from '@/components/ui/button';
import { Toaster } from '@/components/ui/sonner';
import { useIsMobile } from '@/hooks/use-mobile';
import { listenForAppNotices } from '@/shell/appNotices';
import './toaster.css';
import { behind, corner, PHONE_SHEETS, TOAST_CLEAR, TOAST_CLEAR_PHONE, TOAST_EDGE, TOAST_EDGE_PHONE, TOAST_GAP, toastBottom, type Place } from './toastRoom';

/** Sonner's live region, which is always there; its toasts slide in and out over 0.4s. */
const region = () => document.querySelector('section[aria-live][data-react-aria-top-layer]') ?? document.body;
const liveToasts = (within: Element) => [
  ...within.querySelectorAll<HTMLElement>('[data-sonner-toast]:not([data-removed="true"])'),
];
/** Sonner's gap between toasts in a stack. */
const STACK_GAP = 14;
/** Sonner's default: the most toasts shown at once. */
const VISIBLE = 3;

/** A toast that someone may still need: its Undo or Open, or the state of something that goes on, such as a message that waits. */
const needed = (t: ToastT) => !!t.action || t.duration === Infinity || t.type === 'loading';

/** How much of the layout viewport's foot the on-screen keyboard covers, in CSS px. */
function keyboard(): number {
  const v = window.visualViewport;
  return v ? Math.max(0, Math.round(window.innerHeight - v.offsetTop - v.height)) : 0;
}

/** The screen's safe areas, read off a hidden box padded by them (CSS has them; script does not). */
function insets(probe: HTMLElement | null): { top: number; bottom: number } {
  if (!probe) return { top: 0, bottom: 0 };
  const s = getComputedStyle(probe);
  return { top: parseFloat(s.paddingTop) || 0, bottom: parseFloat(s.paddingBottom) || 0 };
}

/** Where the toasts sit on a phone: the column they take (full width less 16 a side, or 360 centred on a wider
 *  phone), 16 px above the keyboard or the safe area, whichever is higher (as the CSS draws them), and at least 16 px
 *  below the top of what shows, past the top safe area. */
function phonePlace(toasts: HTMLElement[], safe: { top: number; bottom: number }): Place {
  const boxes = toasts.map((t) => t.getBoundingClientRect()).filter((r) => r.width > 0);
  const left = boxes.length ? Math.min(...boxes.map((r) => r.left)) : TOAST_EDGE_PHONE;
  const right = boxes.length ? Math.max(...boxes.map((r) => r.right)) : window.innerWidth - TOAST_EDGE_PHONE;
  const top = (window.visualViewport?.offsetTop ?? 0) + TOAST_EDGE_PHONE + safe.top;
  return { left, right, edge: TOAST_EDGE_PHONE + Math.max(keyboard(), safe.bottom), top };
}

/**
 * Toasts sit bottom right on a computer and bottom centre on a phone (spec 3.17), risen above any box marked
 * `data-toast-clear` they would cover, such as a composer with Send at its right end or a dialog's footer
 * (src/shell/toastRoom.ts): `--toast-bottom` says how high. On a phone a dialog is a bottom sheet with its main button
 * at the bottom, so toasts rise above the whole sheet (and above any other sheet, and a list open in it), and a tall
 * sheet that opens while toasts show starts low enough to leave them room at the top (`--sheet-room`,
 * src/mobile.css): no toast covers a button in it (KOB-118).
 *
 * A phone shows one toast at a time, so they never cover the page: a new one takes the last one's place. One with an
 * Undo waits behind it instead, and a button on the edge of the one in front brings those back.
 */
export function AppToaster() {
  const phone = useIsMobile();
  const { toasts } = useSonner();
  const [newest, ...older] = phone ? toasts : [];
  const waiting = older.filter(needed).length;
  const [all, setAll] = useState(false);
  if (all && !waiting) setAll(false);
  useEffect(() => {
    for (const t of older) if (!needed(t)) toast.dismiss(t.id);
  }, [newest?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  // The desktop app's own words for this window, such as a link it held back (src/shell/appNotices.ts).
  useEffect(() => listenForAppNotices(), []);
  useEffect(() => {
    const root = document.documentElement;
    const within = region();
    let frame = 0;
    const watched = new Set<Element>();
    const resized = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => later());
    // While a toast shows, a box can arrive under it or move without changing size (a page opening, a row added
    // above a composer), so the page itself is watched then.
    const page = new MutationObserver(() => later());
    // Made once, before the page is watched: adding it while a toast shows would wake the watcher again.
    const probe = phone ? document.body.appendChild(document.createElement('div')) : null;
    if (probe) {
      probe.setAttribute('aria-hidden', 'true');
      probe.style.cssText =
        'position:fixed;top:0;left:0;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top);padding-bottom:env(safe-area-inset-bottom)';
    }
    // Whether toasts were already showing when `place` last ran, and the room they keep at the top of a phone.
    let showing = false;
    const clearAll = () => {
      showing = false;
      root.style.removeProperty('--toast-bottom');
      root.style.removeProperty('--toast-room');
      root.style.removeProperty('--toast-band');
    };
    // A phone's sheet keeps the room toasts had when it opened (`--sheet-room`, src/mobile.css): one that opens under a
    // toast starts below it, and one already open never moves when a toast comes or goes. A sheet that opened before
    // any toast showed is given none.
    const settle = (room: number) => {
      for (const sheet of document.querySelectorAll<HTMLElement>(PHONE_SHEETS))
        if (!sheet.style.getPropertyValue('--sheet-room')) sheet.style.setProperty('--sheet-room', `${showing ? room : 0}px`);
    };
    const forget = () => {
      for (const box of watched) resized?.unobserve(box);
      watched.clear();
      page.disconnect();
    };
    const place = () => {
      if (!within.querySelector('[data-sonner-toast]')) {
        clearAll();
        forget();
        return;
      }
      const toasts = liveToasts(within);
      // A toast on its way out keeps the room it had until it has gone, so it never fades out on top of the box.
      if (!toasts.length) return;
      // A dialog opening can put a box behind it without adding anything (`inert` or `aria-hidden` set later).
      page.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['inert', 'aria-hidden'] });
      // The stack is open: up to three whole toasts, or the ones a phone shows, newest at the foot, 14 px apart.
      const shown = toasts.filter((t) => t.dataset.visible !== 'false').slice(0, phone ? undefined : VISIBLE);
      const band = shown.reduce((sum, t) => sum + t.offsetHeight, 0) + STACK_GAP * (shown.length - 1);
      // A box behind an open dialog (the page's composer, made inert or hidden while the dialog is up) cannot be
      // pressed, so the toasts do not rise for it and land on the dialog's body. A phone's dialog or sheet always
      // counts: a list opened in it hides the sheet from assistive tech, and the sheet is still there under it.
      const boxes = [...document.querySelectorAll(phone ? TOAST_CLEAR_PHONE : TOAST_CLEAR)].filter(
        (box) => !(box.matches(TOAST_CLEAR) && behind(box)),
      );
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
      const safe = insets(probe);
      // The corner may belong to a sidebar on the right, or to a panel beside the page: they stand next to what is there.
      const wide = (slot: string) => document.querySelector<HTMLElement>(`[data-slot="${slot}"]`)?.offsetWidth ?? 0;
      const beside = phone ? 0 : wide('side-panel') + (root.dataset.side === 'right' ? wide('rail') : 0);
      if (beside) root.style.setProperty('--toast-right', `${beside + TOAST_EDGE + TOAST_GAP}px`);
      else root.style.removeProperty('--toast-right');
      const where = phone ? phonePlace(toasts, safe) : corner(window.innerWidth - beside);
      const bottom = toastBottom(
        { width: window.innerWidth, height: window.innerHeight },
        boxes.map((b) => b.getBoundingClientRect()),
        band,
        where,
      );
      if (bottom === (phone ? TOAST_EDGE_PHONE : TOAST_EDGE)) root.style.removeProperty('--toast-bottom');
      else root.style.setProperty('--toast-bottom', `${Math.ceil(bottom)}px`);
      // A phone's dialog or sheet that opens now starts below the toasts' band, so rising above it leaves them on the
      // screen.
      if (phone) {
        const room = Math.ceil(band + TOAST_EDGE_PHONE + safe.top + TOAST_GAP);
        root.style.setProperty('--toast-room', `${room}px`);
        root.style.setProperty('--toast-band', `${band}px`);
        settle(room);
      } else root.style.removeProperty('--toast-room');
      showing = true;
    };
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    };
    // Heard for every panel in the app, and most of the time there is no toast to place.
    const scrolled = () => {
      if (showing) later();
    };
    // A new toast is placed before it is painted: a mutation is handled before the next frame.
    const watch = new MutationObserver(place);
    watch.observe(within, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-removed', 'data-visible'] });
    // The box moves under a toast that is already showing as the page scrolls, the window changes size or the
    // keyboard comes up.
    window.addEventListener('scroll', scrolled, { capture: true, passive: true });
    window.addEventListener('resize', later);
    // iOS scrolls the visual viewport, not the page, to keep a focused field above the keyboard.
    window.visualViewport?.addEventListener('resize', later);
    window.visualViewport?.addEventListener('scroll', later);
    place();
    return () => {
      watch.disconnect();
      page.disconnect();
      resized?.disconnect();
      window.removeEventListener('scroll', scrolled, { capture: true });
      window.removeEventListener('resize', later);
      window.visualViewport?.removeEventListener('resize', later);
      window.visualViewport?.removeEventListener('scroll', later);
      cancelAnimationFrame(frame);
      probe?.remove();
      clearAll();
    };
  }, [phone]);
  // Sonner reads `offset` from 600 px up and `mobileOffset` below; both are this app's phone below 768. On a phone the
  // toasts keep 16 px above the safe area, unless they have risen higher than that. The stack is always open
  // (`expand`): collapsed, the toasts behind the front one showed as empty bars, their words hidden.
  const phoneBottom = `max(var(--toast-bottom, ${TOAST_EDGE_PHONE}px), calc(${TOAST_EDGE_PHONE}px + env(safe-area-inset-bottom)))`;
  return phone ? (
    <>
      <Toaster
        expand
        visibleToasts={all ? toasts.length : 1}
        position="bottom-center"
        offset={{ bottom: phoneBottom }}
        mobileOffset={{ bottom: phoneBottom, left: TOAST_EDGE_PHONE, right: TOAST_EDGE_PHONE }}
      />
      {/* In the toasts' own region, so it is said when it comes, and pressing it does not close a dialog. */}
      {waiting > 0 &&
        !all &&
        createPortal(
          <Button
            variant="ghost"
            className="toast-more"
            aria-label={`${waiting} more ${waiting === 1 ? 'notice' : 'notices'}`}
            onClick={() => setAll(true)}
          >
            <span>{waiting} more</span>
          </Button>,
          region(),
        )}
    </>
  ) : (
    <Toaster expand position="bottom-right" offset={{ bottom: `var(--toast-bottom, ${TOAST_EDGE}px)`, right: `var(--toast-right, ${TOAST_EDGE}px)` }} />
  );
}

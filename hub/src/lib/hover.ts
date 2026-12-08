import { useSyncExternalStore } from 'react';

/** Whether the main pointer can hover: a mouse or trackpad, not a finger. Hints show only where it can. */
const HOVER = '(hover: hover)';

function subscribe(onChange: () => void) {
  if (typeof window === 'undefined' || !window.matchMedia) return () => {};
  const media = window.matchMedia(HOVER);
  media.addEventListener('change', onChange);
  return () => media.removeEventListener('change', onChange);
}

/** True where the main pointer can hover. Without matchMedia (tests, old engines) it says yes. */
export function canHover() {
  if (typeof window === 'undefined' || !window.matchMedia) return true;
  return window.matchMedia(HOVER).matches;
}

/** canHover, kept current when a tablet gains or loses its trackpad. */
export function useCanHover() {
  return useSyncExternalStore(subscribe, canHover, () => true);
}

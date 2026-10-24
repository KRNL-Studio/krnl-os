/**
 * Scrolling that glides, unless the reader has asked their system for less motion.
 *
 * CSS can switch off animations and transitions for `prefers-reduced-motion` (src/index.css does), but a
 * scroll that script starts with `behavior: 'smooth'` ignores that setting. Every glide goes through the
 * two functions below, which jump instead. `behavior: 'smooth'` anywhere else fails lint.
 */

const REDUCE = '(prefers-reduced-motion: reduce)';

/** True when the reader's system asks for less motion. Also true-safe where there is no window. */
export function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(REDUCE).matches;
}

/** `smooth`, or `auto` (an instant jump) when the reader wants less motion. */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

/** Bring an element into view with a glide, or a jump under reduced motion. */
export function glideIntoView(element: Element | null | undefined, options: Omit<ScrollIntoViewOptions, 'behavior'> = {}) {
  element?.scrollIntoView({ ...options, behavior: scrollBehavior() });
}

/** Scroll a container to a position with a glide, or a jump under reduced motion. */
export function glideTo(container: Element | null | undefined, options: Omit<ScrollToOptions, 'behavior'>) {
  container?.scrollTo({ ...options, behavior: scrollBehavior() });
}

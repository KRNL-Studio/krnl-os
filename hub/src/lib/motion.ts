/**
 * Scrolling that glides, unless the reader has asked their system for less motion.
 *
 * CSS can switch off animations and transitions for `prefers-reduced-motion` (src/index.css does), but a
 * scroll that script starts with `behavior: 'smooth'` ignores that setting. Every glide goes through the
 * two functions below, which jump instead. `behavior: 'smooth'` anywhere else fails lint.
 */

const REDUCE = '(prefers-reduced-motion: reduce)';

/** True when the theme or the operating system asks for less motion. */
export function prefersReducedMotion(): boolean {
  return (
    (typeof document !== 'undefined' && document.documentElement.hasAttribute('data-theme-still')) ||
    (typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia(REDUCE).matches)
  );
}

/** `smooth`, or `auto` (an instant jump) when the reader wants less motion. */
export function scrollBehavior(): ScrollBehavior {
  return prefersReducedMotion() ? 'auto' : 'smooth';
}

/** Bring an element into view with a glide, or a jump under reduced motion. */
export function glideIntoView(
  element: Element | null | undefined,
  options: Omit<ScrollIntoViewOptions, 'behavior'> = {},
  behavior = scrollBehavior(),
) {
  element?.scrollIntoView({ ...options, behavior });
}

/**
 * Bring an element to the top: with a glide when it is drawn and near by. One further off is there at once. The blocks
 * around it in a long page find their size as they are drawn (`content-visibility`), so it is held for the frames that takes.
 */
export function arriveAt(element: HTMLElement, frames = 10) {
  const drawn = element.firstElementChild?.checkVisibility?.({ contentVisibilityAuto: true }) ?? true;
  if (drawn && Math.abs(element.getBoundingClientRect().top) < innerHeight * 2) return glideIntoView(element, { block: 'start' });
  const hold = (left: number) => {
    glideIntoView(element, { block: 'start' }, 'auto');
    if (left) requestAnimationFrame(() => hold(left - 1));
  };
  hold(frames);
}

/** Scroll a container to a position with a glide, or a jump under reduced motion. */
export function glideTo(container: Element | null | undefined, options: Omit<ScrollToOptions, 'behavior'>) {
  container?.scrollTo({ ...options, behavior: scrollBehavior() });
}

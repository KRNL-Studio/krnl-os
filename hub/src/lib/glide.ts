import { useLayoutEffect, useRef, type RefObject } from 'react';
import { animate } from './animate';
import { prefersReducedMotion } from './motion';

/**
 * When a list changes, everything in `ref` marked `data-glide` that has moved glides to its new place. Only transforms move, so a glide
 * costs the page no layout. `key` says when to look: it is the list, not what the rows say.
 */
export function useGlide(ref: RefObject<HTMLElement | null>, key: string) {
  const places = useRef(new Map<HTMLElement, number>());
  useLayoutEffect(() => {
    const was = places.current;
    const now = (places.current = new Map());
    const style = getComputedStyle(document.documentElement);
    const duration = Number.parseFloat(style.getPropertyValue('--dur-long'));
    for (const el of ref.current?.querySelectorAll<HTMLElement>('[data-glide]') ?? []) {
      now.set(el, el.offsetTop);
      const from = (was.get(el) ?? el.offsetTop) - el.offsetTop;
      if (from && duration > 1 && !prefersReducedMotion())
        animate(el, [{ transform: `translateY(${from}px)` }, { transform: 'none' }], { duration, easing: style.getPropertyValue('--ease-out') });
    }
  }, [ref, key]);
}

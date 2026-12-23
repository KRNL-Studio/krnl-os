import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { prefersReducedMotion } from '@/lib/motion';

/* A cover folds to a band, and opens again. The page has its new layout at once, and what moved glides there from where it was, so
   only transforms change while it moves. */

type Place = { x: number; y: number; size: number; lines: number };
type Look = { height: number; places: Map<string, Place> };

function lookAt(cover: HTMLElement): Look {
  const places = new Map<string, Place>();
  for (const el of cover.querySelectorAll<HTMLElement>('[data-fold]'))
    places.set(el.dataset.fold!, {
      x: el.offsetLeft,
      y: el.offsetTop + el.offsetHeight / 2,
      size: Number.parseFloat(getComputedStyle(el).fontSize),
      lines: Number(el.dataset.lines ?? 1),
    });
  return { height: cover.offsetHeight, places };
}

/** The page under the cover moves with it, while its lower edge stays where it is: the page is as tall as it needs to be for the whole
    way, and the room round it is cut out once. Gives back what puts both right again. */
function moveStage(stage: HTMLElement, by: number, timing: KeyframeAnimationOptions): () => void {
  const main = stage.querySelector<HTMLElement>(':scope > main');
  if (!main) return () => {};
  const { offsetWidth: width, offsetHeight: height } = stage;
  const left = main.offsetLeft - stage.offsetLeft;
  const right = left + main.offsetWidth;
  const foot = main.offsetTop - stage.offsetTop + main.offsetHeight;
  const style = getComputedStyle(main);
  const r = Number.parseFloat(style.borderBottomLeftRadius) || 0;
  stage.style.clipPath = `path('M0 ${-Math.abs(by)}H${width}V${height}H${right}V${foot - r}Q${right} ${foot} ${right - r} ${foot}H${left + r}Q${left} ${foot} ${left} ${foot - r}V${height}H0Z')`;
  if (by < 0) main.style.marginBottom = `${Number.parseFloat(style.marginBottom) + by}px`;
  const done = () => {
    stage.style.clipPath = '';
    main.style.marginBottom = '';
  };
  for (const part of stage.children) {
    const glide = part.animate([{ transform: `translateY(${by}px)` }, { transform: 'none' }], timing);
    if (part === main) glide.onfinish = done;
  }
  return done;
}

export function useFold(ref: RefObject<HTMLElement | null>, tall: boolean) {
  const last = useRef<Look | null>(null);
  useLayoutEffect(() => {
    const cover = ref.current;
    if (!cover) return;
    const was = last.current;
    // A cover that has only just come is measured below, once the page is laid out anyway.
    if (!was?.height) return;
    const now = (last.current = lookAt(cover));
    if (was.height === now.height || prefersReducedMotion()) return;
    const style = getComputedStyle(document.documentElement);
    const duration = Number.parseFloat(style.getPropertyValue('--dur-fold'));
    if (!(duration > 1)) return;
    // Each glide is added to what is still moving, so turning back halfway does not jump.
    const timing: KeyframeAnimationOptions = { duration, easing: style.getPropertyValue('--ease-out'), composite: 'add' };
    const appear = (el: Element, pseudoElement?: string) =>
      el.animate([{ opacity: 0 }, { opacity: 0, offset: 0.3 }, { opacity: 1 }], { duration, pseudoElement });
    for (const el of cover.querySelectorAll<HTMLElement>('[data-fold]')) {
      const to = now.places.get(el.dataset.fold!)!;
      const from = was.places.get(el.dataset.fold!);
      // Words that break differently in the two states cannot glide from one to the other.
      if (!from || from.lines !== to.lines) appear(el);
      else {
        el.animate(
          [{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.size / to.size})` }, { transform: 'none' }],
          timing,
        );
        // Its own patch of ground would lie on the page while the page is still on its way.
        appear(el, '::before');
      }
    }
    return moveStage(cover.nextElementSibling as HTMLElement, was.height - now.height, timing);
  }, [ref, tall]);
  // The window or the text size changed: remember where things are now.
  useEffect(() => {
    const cover = ref.current;
    if (!cover) return;
    const sizes = new ResizeObserver(() => (last.current = lookAt(cover)));
    sizes.observe(cover);
    return () => sizes.disconnect();
  }, [ref]);
}

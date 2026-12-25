import { useEffect, useLayoutEffect, useRef, type RefObject } from 'react';
import { animate } from '@/lib/animate';
import { prefersReducedMotion } from '@/lib/motion';
import { panelUnder } from './useRise';

/* A cover folds to a band, and opens again. The page has its new layout at once, and what moved glides there from where it was, so
   only transforms change while it moves. */

/** `raised` is a poster that has made way for the sheet that rises over it: a band in all but the print. */
export type Fold = 'poster' | 'raised' | 'band';

type Place = { x: number; y: number; size: number; lines: number };
type Look = { height: number; stage: number; gap: number; places: Map<string, Place> };

function lookAt(cover: HTMLElement): Look {
  const places = new Map<string, Place>();
  for (const el of cover.querySelectorAll<HTMLElement>('[data-fold]'))
    places.set(el.dataset.fold!, {
      x: el.offsetLeft,
      y: el.offsetTop + el.offsetHeight / 2,
      size: Number.parseFloat(getComputedStyle(el).fontSize),
      lines: Number(el.dataset.lines ?? 1),
    });
  const gap = panelUnder(cover)?.querySelector<HTMLElement>(':scope > .cover-gap');
  return { height: cover.offsetHeight, stage: (cover.nextElementSibling as HTMLElement).offsetTop, gap: gap?.offsetHeight ?? 0, places };
}

/** Where the sheet's upper edge shows when the panel has scrolled this far. */
const edge = ({ stage, gap }: Look, scrolled: number) => stage - Math.max(0, Math.min(scrolled, gap));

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
    const glide = animate(part, [{ transform: `translateY(${by}px)` }, { transform: 'none' }], timing);
    if (part === main) glide.onfinish = done;
  }
  return done;
}

export function useFold(ref: RefObject<HTMLElement | null>, fold: Fold, risen: RefObject<number>) {
  const last = useRef<Look | null>(null);
  useLayoutEffect(() => {
    const cover = ref.current;
    if (!cover) return;
    const was = last.current;
    // A cover that has only just come is measured below, once the page is laid out anyway.
    if (!was?.height) return;
    const now = (last.current = lookAt(cover));
    // Turned over in place, the sheet stays where the hand has it. On the way to another page it starts from there.
    const by = fold !== 'band' && was.gap ? 0 : edge(was, risen.current) - edge(now, 0);
    if ((was.height === now.height && !by) || prefersReducedMotion()) return;
    const style = getComputedStyle(document.documentElement);
    const duration = Number.parseFloat(style.getPropertyValue('--dur-fold'));
    if (!(duration > 1)) return;
    // Each glide is added to what is still moving, so turning back halfway does not jump.
    const timing: KeyframeAnimationOptions = { duration, easing: style.getPropertyValue('--ease-out'), composite: 'add' };
    const appear = (el: Element, pseudoElement?: string) =>
      animate(el, [{ opacity: 0 }, { opacity: 0, offset: 0.3 }, { opacity: 1 }], { duration, pseudoElement });
    for (const el of cover.querySelectorAll<HTMLElement>('[data-fold]')) {
      const to = now.places.get(el.dataset.fold!)!;
      const from = was.places.get(el.dataset.fold!);
      // Words that break differently in the two states cannot glide from one to the other.
      if (!from || from.lines !== to.lines) appear(el);
      else {
        animate(
          el,
          [{ transform: `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.size / to.size})` }, { transform: 'none' }],
          timing,
        );
        // Its own patch of ground would lie on the page while the page is still on its way.
        appear(el, '::before');
      }
    }
    if (by) return moveStage(cover.nextElementSibling as HTMLElement, by, timing);
  }, [ref, fold, risen]);
  // The window or the text size changed: remember where things are now.
  useEffect(() => {
    const cover = ref.current;
    if (!cover) return;
    const sizes = new ResizeObserver(() => (last.current = lookAt(cover)));
    sizes.observe(cover);
    return () => sizes.disconnect();
  }, [ref]);
}

import { createContext, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from 'react';
import { composing } from '@/lib/keys';
import { prefersReducedMotion } from '@/lib/motion';
import { activeWorld, subscribeTheme } from '@/theme/resolver';
import { usePrintLevel } from '@/theme/useLook';
import { tile } from '@/theme/world';
import { ownOf, seriesOf } from './colours';
import { clamp } from './dots';

/** The colour an app is in, when it has one of its own. Without one it is its project's. */
export const AppColour = createContext<string | undefined>(undefined);

export const usePlain = () => usePrintLevel() === 'off';

/** The colour the drawings are in: the app's own, as the theme shows it. A theme without colours of its own keeps it as it is. */
export function useOwn(): string {
  const colour = useContext(AppColour);
  const world = useSyncExternalStore(subscribeTheme, () => activeWorld(colour));
  const plain = usePlain();
  return useMemo(() => (plain && colour ? tile(colour, world.theme.values.page.surfaces.bg).fill : ownOf(world)), [plain, colour, world]);
}

/** Colours for so many parts of a whole, no two of which look alike to anyone. */
export function useSeries(count: number): string[] {
  const { theme } = useSyncExternalStore(subscribeTheme, activeWorld);
  const own = useOwn();
  return useMemo(() => seriesOf(theme, own, count), [theme, own, count]);
}

export function useWidth<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const sizes = new ResizeObserver(() => setWidth(el.clientWidth));
    sizes.observe(el);
    return () => sizes.disconnect();
  }, []);
  return [ref, width] as const;
}

/** Numbers that glide to their new values, or are there at once where less motion is asked for. */
export function useGlide(values: readonly number[], ms = 420): readonly number[] {
  const key = values.join();
  const target = useMemo(() => (key ? key.split(',').map(Number) : []), [key]);
  const [now, setNow] = useState(target);
  const from = useRef(target);
  useEffect(() => {
    const start = from.current;
    if (start === target || start.length !== target.length || prefersReducedMotion()) {
      from.current = target;
      setNow(target);
      return;
    }
    const begun = performance.now();
    let frame = requestAnimationFrame(function step(t) {
      const k = 1 - (1 - clamp((t - begun) / ms)) ** 3;
      from.current = k < 1 ? target.map((v, i) => start[i] + (v - start[i]) * k) : target;
      setNow(from.current);
      if (k < 1) frame = requestAnimationFrame(step);
    });
    return () => cancelAnimationFrame(frame);
  }, [target, ms]);
  return now.length === target.length ? now : target;
}

export type Pick = {
  /** The step that is picked, if one is. */
  at?: number;
  onPick?: (i: number) => void;
  /** What a step says, in the tag and to a screen reader. */
  say: (i: number) => string;
  label: string;
};

/** The pointer, a finger and the arrow keys all move along the same steps. `find` says which one is under the pointer. */
export function useSteps({ at, onPick, say, label }: Pick, count: number, find: (x: number, y: number) => number | null, rows = 1) {
  const [over, setOver] = useState<number | null>(null);
  const [focus, setFocus] = useState(false);
  const last = Math.max(0, count - 1);
  const rest = at ?? last;
  const held = over === null ? null : Math.min(over, last);
  const move = (e: PointerEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    setOver(find(e.clientX - box.left, e.clientY - box.top));
  };
  return {
    shown: count ? (held ?? (focus ? rest : null)) : null,
    props: {
      'role': 'slider',
      'tabIndex': 0,
      'aria-label': label,
      'aria-valuemin': 0,
      'aria-valuemax': last,
      'aria-valuenow': held ?? rest,
      'aria-valuetext': count ? say(held ?? rest) : undefined,
      'onPointerDown': move,
      'onPointerMove': move,
      'onPointerLeave': () => setOver(null),
      'onClick': () => held !== null && onPick?.(held),
      'onFocus': () => setFocus(true),
      'onBlur': () => {
        setFocus(false);
        setOver(null);
      },
      'onKeyDown': (e: KeyboardEvent) => {
        if (e.key === 'Enter' && !composing(e)) return onPick?.(held ?? rest);
        const by = { ArrowLeft: -rows, ArrowRight: rows, ArrowUp: rows > 1 ? -1 : 1, ArrowDown: rows > 1 ? 1 : -1, Home: -last, End: last }[e.key];
        if (!by) return;
        e.preventDefault();
        setOver(clamp((held ?? rest) + by, 0, last));
      },
    } as const,
  };
}

/** Which of so many steps is under a place, when each has a slot of its own, or stands at a point from edge to edge. */
export const slotAt = (count: number, width: number) => (x: number) => clamp(Math.floor((x / Math.max(1, width)) * count), 0, Math.max(0, count - 1));
export const pointAt = (count: number, width: number) => (x: number) => clamp(Math.round((x / Math.max(1, width)) * (count - 1)), 0, Math.max(0, count - 1));

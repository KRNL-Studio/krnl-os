import type { Lamp, Spot } from '@/print/app/press';
import { enterWorld } from '@/theme/resolver';

/* What the living print is showing, said by the pages and read by the one print under them. There is no provider and no context:
   a page says what it wants while it is open, and the newest wish wins, field by field. */

/** The window, as a place needs to know it. All in CSS pixels. */
export type View = {
  width: number;
  height: number;
  phone: boolean;
  /** Too narrow for two columns of words beside a print. */
  tablet: boolean;
  /** The print belongs to its own pages only, so it must not run on under the page it stands over. */
  quiet: boolean;
  /** Where the page begins and ends beside the sidebar. */
  left: number;
  right: number;
  /** How far the print must sink before words can lie on it, in the colours on show. */
  hush: number;
  /** Where the name on a cover ends and its tabs begin, once the page is laid out. */
  room?: Room;
};
export type Room = readonly [from: number, to: number];

/** Where a page wants the print. It is asked again whenever the window or the colours change. */
export type Place = (view: View) => Spot & {
  /** Every tone comes from the project's own colour: at full strength, or so that words can lie on it. */
  tones?: 'own' | 'under';
};

/** The project a page is in. Its colour makes the world, and its name the drawing. */
export type Project = { name: string; colour: string };

export type Scene = {
  /** The project, or null for home. The ground takes its colour too. */
  project?: Project | null;
  /** A drawing by name ('mark', 'heart'), or a character. Without one it is the project's initial, or the mark at home. */
  shape?: string;
  place?: Place;
  /** The print is a part of this page, so it shows at Quiet too: an empty page, say. */
  art?: boolean;
  room?: Room;
  /** A page has begun to cover it, so it stops moving by itself. */
  still?: boolean;
  /** Names of projects someone may open next, from every part of the page together. Their drawings are made while nothing moves. */
  soon?: readonly string[];
  /** One light for each AI at work. They only show at home. */
  lamps?: readonly (Lamp & { name: string; task?: string })[];
};

const wishes: Scene[] = [];
const listeners = new Set<() => void>();
let shown: Scene = {};

function settle() {
  const next: Scene = Object.assign({}, ...wishes.map((w) => Object.fromEntries(Object.entries(w).filter(([, v]) => v !== undefined))));
  const soon = [...new Set(wishes.flatMap((w) => w.soon ?? []))];
  if (soon.length) next.soon = soon.join('\n') === shown.soon?.join('\n') ? shown.soon : soon;
  const keys = new Set([...Object.keys(next), ...Object.keys(shown)]) as Set<keyof Scene>;
  if ([...keys].every((key) => next[key] === shown[key])) return;
  shown = next;
  enterWorld(next.project?.colour ?? null);
  listeners.forEach((fn) => fn());
}

/**
 * Ask for something. Call `change` with the whole new wish, and `drop` when the page closes. An `under` wish lies below every
 * other: the shell's own, as a page that opens in the same moment asks first.
 */
export function ask(scene: Scene, under = false) {
  let mine = scene;
  if (under) wishes.unshift(mine);
  else wishes.push(mine);
  settle();
  return {
    change(next: Scene) {
      wishes[wishes.indexOf(mine)] = next;
      mine = next;
      settle();
    },
    drop() {
      wishes.splice(wishes.indexOf(mine), 1);
      // The page that takes its place asks in this same moment, so the ground is painted once, and still before anything is seen.
      queueMicrotask(settle);
    },
  };
}

export const scene = () => shown;
export function onScene(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

const gatherers = new Set<() => void>();
/** Scatter the print and let it gather again, for a moment worth marking. */
export const gather = () => gatherers.forEach((fn) => fn());
export function onGather(listener: () => void) {
  gatherers.add(listener);
  return () => void gatherers.delete(listener);
}

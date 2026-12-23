import { createPlatePrint, type Print as PlatePrint, type PrintOptions } from './print';
import { FRAGMENT, type Drawing, type Values } from './shaders';
import type { Plate } from './surface';

/* The living print: the KRNL mark drawn as a halftone, lit from its centre. Plain TypeScript and WebGL2, with no React and no
   library. react.ts is the hook for a React page. See README.md for how to put one somewhere new. */
export { createLoop, type Again, type Loop, type TaskOptions, type Tick } from './loop';
export { wantsStill, type PrintState } from './print';
export { approach, clamp, ease, ink, mix, part, settle, turnInks, type Ink, type Palette, type Turn } from './ink';
export { hero, place, rest, type HeroPose } from './scenes';
export type { Drawing } from './shaders';

const PICTURE: Record<Drawing, Plate['picture']> = { mark: 'field', day: 'hills', people: 'field' };

export type Print<D extends Drawing> = PlatePrint<Values[D]>;

/** A print of one of the drawings in shaders.ts. Something with a drawing of its own calls `createPlatePrint` in print.ts, and
 *  then none of these shaders are downloaded with it. */
export function createPrint<D extends Drawing>(host: HTMLElement, drawing: D, options: PrintOptions): Print<D> {
  return createPlatePrint<Values[D]>(host, { fragment: FRAGMENT[drawing], picture: PICTURE[drawing] }, options);
}

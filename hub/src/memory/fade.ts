import { useSyncExternalStore } from 'react';
import { rgba, type Theme } from '@/theme/contract';
import { wornContrast } from '@/theme/contrast';
import { activeTheme, subscribeTheme } from '@/theme/resolver';

/* A line of About me loses ink as it gets old, until someone checks it. The ink goes in small holes, as from a printer running
   dry, and in a theme without art the line turns grey instead. Words say the age as well, so the fading is never the only sign. */

const DAY = 86_400_000;
/** A line this young has all its ink. */
export const FRESH_DAYS = 60;
/** A line this old is as pale as it gets. */
export const PALE_DAYS = 270;

/** How far a line has faded: 0 for one checked in the last two months, 1 after nine. */
export const wearOf = (confirmedAt: number, now: number) =>
  Math.min(1, Math.max(0, ((now - confirmedAt) / DAY - FRESH_DAYS) / (PALE_DAYS - FRESH_DAYS)));

/** What is left must still read easily: 4.5:1, and a little over for the edges of the holes. */
export const LEAST = 4.6;
/** However much a theme's contrast allows, this much of a line is always there. */
const MOST = 0.3;
/** The holes stand on a grid of this many pixels, with an edge this soft. memory.css draws them. */
export const GRID = 4;
export const EDGE = 0.5;

/** The share of a theme's ink that a line can lose and still be read. */
export function mostLost(theme: Theme): number {
  const { surfaces, text } = theme.values.page;
  const [ink, paper] = [rgba(text.fg)!, rgba(surfaces.bg)!];
  let most = 0;
  while (most < MOST && wornContrast(ink, paper, most + 0.005) >= LEAST) most += 0.005;
  return most;
}

/** The radius of holes that take no more than this share of the ink, their soft edge counted. */
export function holesFor(share: number): number {
  const area = (share * GRID * GRID) / Math.PI;
  const round = (Math.sqrt(Math.max(0, 4 * area - (EDGE * EDGE) / 3)) - EDGE) / 2;
  // On a screen with one pixel to a pixel a hole is only the four pixels round its middle, and each loses more than the circle would.
  const square = Math.SQRT1_2 - EDGE * (1 - (share * GRID * GRID) / 4);
  return Math.max(0, Math.min(round, square));
}

/** The largest holes a line can have in the theme that is on. */
export const usePalest = () => useSyncExternalStore(subscribeTheme, () => holesFor(mostLost(activeTheme())));

/**
 * Project marks never come near orange or red (docs/design/kernel-ui-spec.md 2.4): orange means "your move" and
 * red means danger. A stored colour within OKLab ΔE 0.20 of the brand orange or the danger red shows as the
 * nearest allowed hue. Existing projects can still have a stored amber mark.
 */

import { oklab } from '@/theme/oklch';

/** The eight colours the project picker offers. */
export const PROJECT_COLOURS = ['#4f46e5', '#0e7490', '#15803d', '#7e22ce', '#1d4ed8', '#4d7c0f', '#a21caf', '#475569'] as const;

/** A new project's colour until someone picks one: the first that the fewest projects here have. */
export function freshColour(taken: readonly string[]): string {
  const times = (colour: string) => taken.filter((t) => t.toLowerCase() === colour).length;
  return PROJECT_COLOURS.reduce((best, colour) => (times(colour) < times(best) ? colour : best));
}

/** The hues a mark must keep away from: --brand, and --danger-fg in light and dark. */
export const AVOIDED = ['#ea4711', '#c4302a', '#ec6a62'] as const;

/** How far a mark keeps from each avoided hue, in OKLab. */
export const MIN_DISTANCE = 0.2;

/** Today's stored colours that sit too close, with the hue each shows as. */
const KNOWN: Record<string, string> = { '#b45309': '#4d7c0f', '#be123c': '#a21caf', '#9f1239': '#86198f' };

/** The OKLab distance between two hex colours. */
export function deltaE(a: string, b: string): number {
  const x = oklab(a);
  const y = oklab(b);
  if (!x || !y) return Infinity;
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
}

const tooClose = (hex: string) => AVOIDED.some((c) => deltaE(hex, c) < MIN_DISTANCE);

/** The colour a project's mark is drawn in, from the colour stored on the project. */
export function markColour(stored: string | null | undefined): string {
  const fallback = PROJECT_COLOURS[7];
  if (!stored) return fallback;
  const hex = stored.trim().toLowerCase();
  if (KNOWN[hex]) return KNOWN[hex];
  if (!oklab(hex) || !tooClose(hex)) return stored;
  let best: string = fallback;
  let distance = Infinity;
  for (const c of PROJECT_COLOURS) {
    const d = deltaE(hex, c);
    if (d < distance) [best, distance] = [c, d];
  }
  return best;
}

/**
 * The fill of a project's 8 px mark (spec 2.5): its colour mixed 35% toward the text colour. That keeps the hue
 * and moves its lightness away from every ground (the chroma drops by a third), so the mark reaches 3:1 as a graphic (WCAG
 * 1.4.11) in both themes, on a selected row too. Mixed toward the panel it was 1.1 to 2.3:1 in dark.
 */
export function markFill(stored: string | null | undefined): string {
  return `color-mix(in oklab, ${markColour(stored)} 65%, var(--foreground))`;
}

import { hex, lch } from '@/theme/oklch';
import type { Theme } from '@/theme/contract';
import { isDark, ratio, type World } from '@/theme/world';

/* Colours for the parts of a whole, worked out for the theme and the app's own colour. The first is the app's. Each of the others is the
   one furthest from those before it, to every kind of colour vision, so no two of them can be mistaken for each other. */

type Three = [number, number, number];
const SEEN: Record<'all' | 'protan' | 'deutan', number[]> = {
  all: [1, 0, 0, 0, 1, 0, 0, 0, 1],
  protan: [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
  deutan: [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
};
const linear = (colour: string): Three =>
  [1, 3, 5].map((i) => {
    const c = Number.parseInt(colour.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as Three;
function lab([r, g, b]: Three): Three {
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
function as(colour: string, sight: keyof typeof SEEN): Three {
  const [r, g, b] = linear(colour);
  const k = SEEN[sight];
  const cut = (v: number) => Math.min(1, Math.max(0, v));
  return lab([cut(k[0] * r + k[1] * g + k[2] * b), cut(k[3] * r + k[4] * g + k[5] * b), cut(k[6] * r + k[7] * g + k[8] * b)]);
}
const apart = (a: string, b: string, sight: keyof typeof SEEN) => {
  const [p, q] = [as(a, sight), as(b, sight)];
  return 100 * Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);
};
/** How well two colours are told apart by whoever has it hardest. Full colour vision asks for twice as much. */
const clear = (a: string, b: string) => Math.min(apart(a, b, 'all') / 2, apart(a, b, 'protan'), apart(a, b, 'deutan'));

/** The colour an app's drawings are in: the strongest one in its print that can be seen on the page. */
export function ownOf({ theme, print }: World): string {
  const { surfaces, controls, actions } = theme.values.page;
  const strength = (c: string) => (lch(c)?.c ?? 0) * (lch(c)?.l ?? 0);
  return [controls.focus, actions.attention, print.hot, print.figure].filter((c, i) => !i || ratio(c, surfaces.bg) >= 2.9).sort((a, b) => strength(b) - strength(a))[0];
}

const kept = new Map<string, string[]>();
export function seriesOf(theme: Theme, first: string, count = 4): string[] {
  const { surfaces } = theme.values.page;
  const key = [surfaces.bg, first, count].join();
  const known = kept.get(key);
  if (known) return known;
  const dark = isDark(surfaces.bg);
  const [low, high] = dark ? [0.56, 0.68] : [0.48, 0.63];
  const own = lch(first) ?? { l: 0.5, c: 0.15, h: 30 };
  const out = [hex({ l: Math.min(high, Math.max(low, own.l)), c: Math.max(0.12, own.c), h: own.h })];
  const choices: string[] = [];
  // Between orange and green a dark colour is mud, so there only a light one will do.
  for (let h = 0; h < 360; h += 10) for (const l of h >= 55 && h <= 125 ? [dark ? 0.695 : 0.77] : [low, (low + high) / 2, high]) choices.push(hex({ l, c: 0.155, h }));
  while (out.length < count) {
    let best = choices[0];
    let most = -1;
    for (const c of choices) {
      if ((lch(c)?.c ?? 0) < 0.102) continue;
      const least = Math.min(...out.map((o) => clear(o, c)));
      if (least > most) [best, most] = [c, least];
    }
    out.push(best);
  }
  kept.set(key, out);
  return out;
}

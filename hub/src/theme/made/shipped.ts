import { shipped } from '../builtins';
import type { Lines, Theme } from '../contract';
import { build, takeApart, type Parts } from './make';

/* Three themes made with the maker, from very quiet to very loud. Each is kept as what was chosen in it, and the rest is worked out
   from that as it is for anyone's. */

const made = (id: string, name: string, [ground, paper, ink, action, spark]: string[], chosen: Partial<Parts>): Theme =>
  build({ ...takeApart(shipped.themes[0], id, name), seeds: { ground, paper, ink, action, spark }, ...chosen }).theme;

/** A round outline of this many points, or a long one when its two halves are drawn apart, turned round the middle. */
function outline(points: number, radius: number, out = 0, long = 0, turn = 0): number[] {
  return Array.from({ length: points }, (_, i) => ((i + 0.5) * 2 * Math.PI) / points).flatMap((a) => {
    const [x, y] = [radius * Math.cos(a), radius * Math.sin(a) + out + Math.sign(Math.sin(a)) * long];
    return [x * Math.cos(turn) - y * Math.sin(turn), x * Math.sin(turn) + y * Math.cos(turn)].map((n) => Math.round(n) + 0);
  });
}
const SUN: Lines = { lines: [outline(28, 38), ...Array.from({ length: 8 }, (_, i) => outline(14, 9, 70, 7, (i * Math.PI) / 4))], solid: true };

export const MADE: readonly Theme[] = [
  made('letterpress', 'Letterpress', ['#e8e2d5', '#fbf8f0', '#2a221d', '#7c2d1c', '#a8492b'], {
    art: { print: 'quiet', colours: 'quiet', drawing: 'krnl' },
    density: 'comfortable',
    corners: 3,
    motion: { tempo: 0.8, distance: 0.5, still: false },
    extra: { letters: { words: 'geist', titles: 'serif' } },
  }),
  made('night-shift', 'Night shift', ['#0a0d0b', '#0f1411', '#c9f2d3', '#4ade80', '#f4e869'], {
    art: { print: 'quiet', colours: 'quiet', drawing: 'krnl' },
    density: 'compact',
    corners: 0,
    motion: { tempo: 1, distance: 1, still: true },
    extra: { letters: { words: 'mono', titles: 'mono' } },
  }),
  made('marigold', 'Marigold', ['#ffb31a', '#fffaf0', '#1e1a14', '#1e1a14', '#fffdf5'], {
    art: { print: 'full', colours: 'loud', drawing: 'krnl' },
    corners: 10,
    extra: { drawing: SUN, letters: { words: 'geist', titles: 'serif' } },
  }),
];

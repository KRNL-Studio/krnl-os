import { MARK } from '@/shell/mark';

/* The drawings the app's print can take besides a letter. Each is a few strokes on a sheet about 200 units across, centred on 0.
   path.ts reads them, so they use only its three commands: M, L and Q. */

export type Drawing = {
  strokes: readonly string[];
  /** Turned clockwise, in degrees, about the centre. */
  turn?: number;
  move?: readonly [number, number];
  /** The stroke that is always lit. Every stroke is when it is left out. */
  lit?: number;
  /** A solid point at the end of the lit stroke. */
  point?: readonly [number, number];
};

const heart =
  'M0 72Q-51.1 37.3 -66.4 6Q-81.7 -25.3 -72.3 -45.3Q-62.9 -65.3 -40 -66Q-22.1 -65.3 -12.5 -55.3Q-2.9 -45.2 0 -34' +
  'Q2.9 -45.2 12.5 -55.3Q22.1 -65.3 40 -66Q62.9 -65.3 72.3 -45.3Q81.7 -25.3 66.4 6Q51.1 37.3 0 72';

export const DRAWINGS = {
  mark: {
    strokes: [...MARK.ridges, MARK.accentRidge],
    move: [-97, -117],
    lit: MARK.ridges.length,
    point: [MARK.dot.cx, MARK.dot.cy],
  },
  heart: { strokes: [heart, 'M-62 8L-28 8L-14 -18L6 30L20 8L62 8'] },
  key: {
    turn: -42,
    strokes: [
      'M-20 0Q-20 14.1 -30 24Q-39.9 34 -54 34Q-68.1 34 -78 24Q-88 14.1 -88 0Q-88 -14.1 -78 -24Q-68.1 -34 -54 -34Q-39.9 -34 -30 -24Q-20 -14.1 -20 0',
      'M-42 0Q-42 5 -45.5 8.5Q-49 12 -54 12Q-59 12 -62.5 8.5Q-66 5 -66 0Q-66 -5 -62.5 -8.5Q-59 -12 -54 -12Q-49 -12 -45.5 -8.5Q-42 -5 -42 0',
      'M-20 0L92 0',
      'M66 0L66 26',
      'M91 0L91 34',
    ],
  },
  clip: {
    turn: 32,
    strokes: [
      'M10 -34L10 36Q10 40.1 7.1 43.1Q4.1 46 0 46Q-4.1 46 -7.1 43.1Q-10 40.1 -10 36L-10 -52Q-10 -60.3 -4.1 -66.1Q1.7 -72 10 -72' +
        'Q18.3 -72 24.1 -66.1Q30 -60.3 30 -52L30 52Q30 64.4 21.2 73.2Q12.4 82 0 82Q-12.4 82 -21.2 73.2Q-30 64.4 -30 52L-30 -34',
    ],
  },
  pointer: { turn: -6, move: [-2, 0], strokes: ['M-44 -76L-44 62L-12 32L12 84L36 73L13 23L56 23L-44 -76'] },
  gate: {
    move: [0, -4],
    strokes: ['M-94 -62Q-60 -50 0 -50Q60 -50 94 -62', 'M-66 -24L66 -24', 'M-44 -50L-52 80', 'M44 -50L52 80', 'M0 -50L0 -24'],
  },
} satisfies Record<string, Drawing>;

export type DrawingName = keyof typeof DRAWINGS;

const PICTURES: Record<Exclude<DrawingName, 'mark'>, string> = {
  heart: '❤🧡💛💚💙💜🤎🖤🤍💗💖💓💘💝💞💕🩷🩵🩶',
  key: '🔑🗝🔐🔏',
  clip: '📎🖇',
  pointer: '🖱👆👉☝',
  gate: '⛩',
};

/** The drawing for a picture character, if there is one. The mark after some of them only asks for colour. */
export function drawingFor(character: string): DrawingName | undefined {
  const [first] = character;
  if (!first) return;
  return (Object.keys(PICTURES) as (keyof typeof PICTURES)[]).find((name) => [...PICTURES[name]].includes(first));
}

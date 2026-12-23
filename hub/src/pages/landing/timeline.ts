import { clamp, ease, mix, part } from '@/print';
import type { IconName } from './icons';

/* One day with three AIs, as a timeline from 0 (09:10) to 1 (19:45). Everything on the stage is worked out from that one number, so
   the sun can be dragged to any moment and the page is right. */

/** A whole day, and the pause before the next one, in ms. */
const SPAN = 26000;
const REST = 4200;
/** Where the day stands for anyone who does not get the animation. */
export const STILL_AT = 0.3;
export const FIRST = 0.02;

type Line = {
  text: string;
  from: number;
  /** Typed by the person, and finished by this time. */
  typed?: number;
  /** The tool an agent in a terminal used. */
  tool?: string;
  saved?: boolean;
};
type Talk = { ai: string; on: string; look: 'chat' | 'term' | 'phone'; from: number; lines: Line[] };

export const TALKS: Talk[] = [
  {
    ai: 'Claude',
    on: 'Laptop',
    look: 'chat',
    from: 0,
    lines: [
      { text: 'Retina exports look soft. Can we fix it before Friday?', from: 0.025, typed: 0.1 },
      { text: 'Yes. I’ve written the plan, saved the decision and opened three issues.', from: 0.125 },
      { text: 'Saved to ClipBubble in KRNL OS', saved: true, from: 0.155 },
    ],
  },
  {
    ai: 'Codex',
    on: 'Terminal',
    look: 'term',
    from: 0.345,
    lines: [
      { text: 'take the first issue', from: 0.365, typed: 0.415 },
      { tool: 'krnl', text: 'read the plan and 1 decision', from: 0.43 },
      { tool: 'edit', text: 'exporter/sampling.swift', from: 0.465 },
      { tool: 'test', text: '28 of 28 passed', from: 0.5 },
      { text: 'CLP-51 is done. One question for you on CLP-53.', from: 0.53 },
    ],
  },
  {
    ai: 'ChatGPT',
    on: 'Phone',
    look: 'phone',
    from: 0.68,
    lines: [
      { text: 'What’s left?', from: 0.7, typed: 0.735 },
      { text: 'CLP-51 is done and CLP-52 is in review. CLP-53 needs you: which sizes do we export?', from: 0.755 },
      { text: '1x, 2x and 3x', from: 0.82, typed: 0.86 },
      { text: 'Saved. Claude can pick it up in the morning.', from: 0.885 },
    ],
  },
];

/** The lines a person types, in order. */
export const TYPED = TALKS.flatMap(({ lines }) =>
  lines.flatMap((line) => (line.typed === undefined ? [] : [{ text: line.text, from: line.from, to: line.typed }])),
);

type Slot = {
  icon: IconName | 'mark';
  title: string;
  /** Which conversation it leaves, and when it lands. */
  talk: number;
  lands: number;
  /** What it says at its end, and from when. */
  says: { label: string; from: number; look?: 'needs' | 'done' }[];
};

export const SLOTS: Slot[] = [
  { icon: 'docs', title: 'Retina export plan', talk: 0, lands: 0.17, says: [{ label: 'Doc', from: 0 }] },
  { icon: 'mark', title: 'PNG only, no GIFs yet', talk: 0, lands: 0.2, says: [{ label: 'Decision', from: 0 }] },
  {
    icon: 'issues',
    title: 'CLP-51 Edge sampling',
    talk: 0,
    lands: 0.23,
    says: [
      { label: 'Open', from: 0 },
      { label: 'Done', from: 0.55, look: 'done' },
    ],
  },
  {
    icon: 'issues',
    title: 'CLP-52 Colour profile',
    talk: 0,
    lands: 0.245,
    says: [
      { label: 'Open', from: 0 },
      { label: 'In review', from: 0.64 },
    ],
  },
  {
    icon: 'issues',
    title: 'CLP-53 Export sizes',
    talk: 0,
    lands: 0.26,
    says: [
      { label: 'Open', from: 0 },
      { label: 'Needs you', from: 0.58, look: 'needs' },
      { label: 'Ready', from: 0.9, look: 'done' },
    ],
  },
  { icon: 'out', title: '#212 Edge sampling', talk: 1, lands: 0.57, says: [{ label: 'Pull request', from: 0 }] },
  { icon: 'mark', title: 'Export 1x, 2x and 3x', talk: 2, lands: 0.9, says: [{ label: 'Decision', from: 0 }] },
  {
    icon: 'docs',
    title: 'Brief for tomorrow',
    talk: 2,
    lands: 0.95,
    says: [{ label: 'Ready', from: 0, look: 'done' }],
  },
];
/** How long a slot is in the air. */
const FLIGHT = 0.028;

export const CAPTIONS = [
  { text: 'You talk it through with Claude.', from: 0 },
  { text: 'Claude writes the plan, the decision and three issues.', from: 0.15 },
  { text: 'Codex opens. It has already read them.', from: 0.35 },
  { text: 'Codex finishes the first issue and leaves a question.', from: 0.5 },
  { text: 'On the way home, you ask ChatGPT.', from: 0.69 },
  { text: 'Your answer is saved. Tomorrow starts from here.', from: 0.88 },
];
export const PLACES = [
  { text: 'Morning, at your desk', from: 0 },
  { text: 'Afternoon, in the terminal', from: 0.345 },
  { text: 'Evening, on your phone', from: 0.68 },
];
/** From here the sky is dark enough for light words. */
export const LATE = 0.6801;

/** The last of a list that has begun. Lists are in order of time. */
export const latest = <T extends { from: number }>(list: readonly T[], t: number): T =>
  list.filter(({ from }) => t >= from).pop() ?? list[0];

/** Every moment at which something on the stage appears, leaves or changes its words. Between two of them only positions move. */
export const CUTS = [
  ...new Set([
    0,
    LATE,
    ...[
      ...CAPTIONS,
      ...PLACES,
      ...TALKS,
      ...TALKS.flatMap((talk) => talk.lines),
      ...SLOTS.flatMap((slot) => slot.says),
    ].map(({ from }) => from),
    ...SLOTS.flatMap(({ lands }) => [lands - FLIGHT, lands]),
  ]),
].sort((a, b) => a - b);

/** The last of those moments, as an index into `CUTS`. */
export const cutAt = (t: number) => CUTS.filter((cut) => t >= cut).length - 1;

export function clockAt(t: number): string {
  const minutes = Math.round(mix(9 * 60 + 10, 19 * 60 + 45, t));
  return `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
}

/** How many letters of a typed line are on the screen. */
export const lettersAt = (length: number, from: number, to: number, t: number) =>
  Math.round(part(t, from, to) * length);

/** Where the sun is, as a share of the stage. */
export function sunAt(t: number, phone: boolean): [number, number] {
  return phone
    ? [mix(0.6, 0.87, t), 0.155 - 0.075 * Math.sin(Math.PI * mix(0.1, 0.9, t))]
    : [mix(0.17, 0.86, t), 0.55 - 0.36 * Math.sin(Math.PI * mix(0.16, 0.9, t))];
}

/** The time of day for a finger at `x`, a share of the stage's width. */
export const timeAt = (x: number, phone: boolean) => part(x, sunAt(0, phone)[0], sunAt(1, phone)[0]);

/** How far a slot has flown, 0 to 1. */
export const flightAt = (lands: number, t: number) => ease(part(t, lands - FLIGHT, lands));
export const hasLeft = (lands: number, t: number) => t >= lands - FLIGHT;

/** The transform of a slot in the air, given how far away it started. */
export function flightPath(e: number, dx: number, dy: number): string {
  return `translate(${dx * (1 - e)}px,${dy * (1 - e) - Math.sin(e * Math.PI) * 70}px) rotate(${(1 - e) * -4}deg)`;
}

/** The day's own clock. `playing` is off while a person has hold of it. */
export type Clock = { t: number; playing: boolean; rested: number };

/** One frame of the day. It starts again after a rest, unless nobody is there. */
export function advance(clock: Clock, dt: number, idle: boolean): Clock {
  if (!clock.playing) return clock;
  if (clock.t < 1) return { ...clock, t: clamp(clock.t + dt / SPAN), rested: 0 };
  if (idle) return clock;
  const rested = clock.rested + dt;
  return rested > REST ? { ...clock, t: 0, rested: 0 } : { ...clock, rested };
}

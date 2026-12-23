import { ridge } from '@/print/path';
import { MARK } from '@/shell/mark';

/* The memory print: things people told their AIs, set along the ridges of the mark. */

type Fact = { ridge: number; text: string; kind: 'About you' | 'Decision'; who: string; when: string; size: number };

const YOU = MARK.ridges.length;

/** `size` is the type size that fills the ridge. tests/screens/landing.spec.ts checks that each line fits in a real browser. */
const SAID: Fact[] = [
  {
    ridge: YOU,
    text: 'Keep it simple and say it plainly',
    kind: 'About you',
    who: 'You told Claude',
    when: '12 December',
    size: 12.1,
  },
  {
    ridge: 1,
    text: 'Ship on Fridays, never the day before a holiday, and tell Mira',
    kind: 'Decision',
    who: 'You and Mira, in #launch',
    when: '3 December',
    size: 11.45,
  },
  {
    ridge: 2,
    text: 'British spelling please',
    kind: 'About you',
    who: 'You told ChatGPT',
    when: '28 November',
    size: 11.7,
  },
  {
    ridge: 3,
    text: 'Solo first, teams after',
    kind: 'Decision',
    who: 'You told Claude',
    when: '19 December',
    size: 12.3,
  },
  { ridge: 4, text: 'Dark by day', kind: 'About you', who: 'You told Codex', when: '6 December', size: 10.6 },
  { ridge: 5, text: 'PNG only, for now', kind: 'Decision', who: 'You told Claude', when: 'this morning', size: 12.1 },
  {
    ridge: 6,
    text: 'Ask me before you delete it',
    kind: 'About you',
    who: 'You told Codex',
    when: '14 December',
    size: 11.4,
  },
  { ridge: 7, text: 'Test it on a phone', kind: 'About you', who: 'You told Claude', when: '9 December', size: 11 },
  { ridge: 0, text: 'Be brief', kind: 'About you', who: 'You told ChatGPT', when: '1 December', size: 11.8 },
];

const at = ({ x, y }: { x: number; y: number }) => `${x.toFixed(2)} ${y.toFixed(2)}`;

/** A ridge as a line of type, read from its far end so the words climb the print. */
function line(index: number): string {
  const path = ridge(index === YOU ? MARK.accentRidge : MARK.ridges[index]);
  const { length } = path;
  // The two short arches bend too sharply for words, so each becomes one gentle curve.
  if (index === 3 || index === 4) {
    const [a, m, z] = [path.at(length), path.at(length / 2), path.at(0)];
    const bend = (k: 'x' | 'y') => m[k] * 1.55 - (a[k] + z[k]) * 0.275;
    return `M${at(a)}Q${at({ x: bend('x'), y: bend('y') })} ${at(z)}`;
  }
  const count = Math.ceil(length / 7);
  const points = Array.from({ length: count + 1 }, (_, i) => path.at(length * (1 - i / count)));
  let d = `M${at(points[0])}`;
  for (let i = 1; i < count; i++) {
    const next = points[i + 1];
    d += `Q${at(points[i])} ${at({ x: (points[i].x + next.x) / 2, y: (points[i].y + next.y) / 2 })}`;
  }
  return `${d}L${at(points[count])}`;
}

export const FACTS = SAID.map((fact) => ({ ...fact, d: line(fact.ridge), you: fact.ridge === YOU }));

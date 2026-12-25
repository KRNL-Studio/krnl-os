/* How a name of any length is set as a headline. Its width is worked out from its letters, so nothing is measured on the page. */

/** Widths in ems, close enough for Geist at the headline's weight. */
const NARROW = /[iIjl|.,:;'’!()[\]{}]/;
const SLIM = /[frt\-"“”/\\*°]/;
const WIDE = /[mwMWOQGCD@%&]/;
const SQUARE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Extended_Pictographic}]/u;
const MARK = /\p{M}|\u200d|\ufe0f/u;
/** The headline's letters stand closer than the font's own. */
const TIGHT = 0.062;

/** Holds two words together, so a line never ends between them. */
const NBSP = '\u00a0';

const letter = (c: string) =>
  MARK.test(c) ? 0 : c === ' ' || c === NBSP ? 0.2 : (SQUARE.test(c) ? 1.06 : NARROW.test(c) ? 0.28 : SLIM.test(c) ? 0.4 : WIDE.test(c) ? 0.82 : /\p{Lu}/u.test(c) ? 0.68 : 0.59) - TIGHT;

export const widthOf = (text: string) => [...text].reduce((sum, c) => sum + letter(c), 0);

const PICTURE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator})(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|\p{Emoji_Modifier}|\p{M}|\u200d|\ufe0f)*\s*(?=[\p{L}\p{N}])/u;

/** The name beside its own print. A picture it starts with is what the print is of, so it is not said twice. */
export const besidePrint = (name: string) => name.trim().replace(PICTURE, '');

/** Where a name may be broken: at its spaces, and between the characters of a script that has none. */
const parts = (name: string) => name.trim().split(/[^\S\u00a0]+/).flatMap((word) => (SQUARE.test(word) && word.length > 6 ? [...word].map((c, i) => ({ c, joined: i > 0 })) : [{ c: word, joined: false }]));

/** The fewest wide lines: the break that leaves the longest line shortest. */
function broken(words: ReturnType<typeof parts>, count: number): string[] | undefined {
  if (words.length < count) return undefined;
  const line = (from: number, to: number) => words.slice(from, to).reduce((text, { c, joined }) => text + (joined || !text ? '' : ' ') + c, '');
  let best: string[] | undefined;
  let least = Infinity;
  const place = (from: number, left: number, lines: string[]) => {
    if (left === 1) {
      const all = [...lines, line(from, words.length)];
      const width = Math.max(...all.map(widthOf));
      if (width < least) [least, best] = [width, all];
      return;
    }
    for (let to = from + 1; to <= words.length - left + 1; to++) place(to, left - 1, [...lines, line(from, to)]);
  };
  place(0, count, []);
  return best;
}

/** At its largest a headline has room for this many ems across, and for this many lines down. */
const ACROSS = 4.7;
const DOWN = 1.9;

export type Headline = {
  lines: string[];
  /** The longest line, in ems. The style sheet divides the room by it. */
  wide: number;
};

/** One line if it can be large on one line. If not, two or three, when that makes the letters clearly larger. */
export function headline(name: string): Headline {
  const words = parts(name);
  let best: Headline = { lines: [name.trim()], wide: widthOf(name.trim()) };
  let size = Math.min(1, ACROSS / best.wide);
  for (const count of [2, 3]) {
    const lines = words.length > 40 ? undefined : broken(words, count);
    if (!lines) break;
    const wide = Math.max(...lines.map(widthOf));
    const next = Math.min(1, ACROSS / wide, DOWN / count);
    if (next > size * 1.2) [best, size] = [{ lines, wide }, next];
  }
  return { ...best, wide: Math.round(best.wide * 100) / 100 };
}

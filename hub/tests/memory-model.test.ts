/* What About me and Decisions work out before anything is drawn: how far a line has faded, what is said about it, and which row on
   screen it is. */
import { describe, expect, test } from 'vitest';
import { EDGE, GRID, LEAST, holesFor, mostLost, wearOf } from '../src/memory/fade';
import { rowsFor } from '../src/memory/rows';
import { plainWords } from '../src/lib/plainWords';
import { askSaid, changeSaid, checkedSaid, decidedSaid, lineSaid, linesOf, readersSaid, uncheckedFor } from '../src/memory/words';
import { shipped } from '../src/theme/builtins';
import { rgba } from '../src/theme/contract';
import { wornContrast } from '../src/theme/contrast';

const DAY = 86_400_000;
const now = new Date(2026, 11, 22, 12).getTime();
const daysAgo = (n: number) => now - n * DAY;

test('About me gets one line for each thing written, without the marks of a pasted list', () => {
  expect(linesOf('- I work mornings\n\n  * Keep  answers short \n2. Northwind is my shop\n')).toEqual([
    'I work mornings',
    'Keep answers short',
    'Northwind is my shop',
  ]);
  expect(linesOf(' \n')).toEqual([]);
  // A line that only starts like a list keeps its words.
  expect(linesOf('-5 degrees is too cold\n3.5 days a week')).toEqual(['-5 degrees is too cold', '3.5 days a week']);
});

describe('the fading ink', () => {
  test('a line keeps all its ink for two months, then loses it evenly until nine', () => {
    expect([0, 59, 60].map((n) => wearOf(daysAgo(n), now))).toEqual([0, 0, 0]);
    expect(wearOf(daysAgo(165), now)).toBeCloseTo(0.5);
    expect([270, 4000].map((n) => wearOf(daysAgo(n), now))).toEqual([1, 1]);
    // A clock that runs behind the core's is no reason to fade.
    expect(wearOf(now + DAY, now)).toBe(0);
  });

  /** The share of the ink the holes really take, on a screen with this many pixels to a CSS pixel. */
  const taken = (radius: number, density: number) => {
    const n = GRID * density;
    let gone = 0;
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const from = Math.hypot((x + 0.5) / density - GRID / 2, (y + 0.5) / density - GRID / 2);
        gone += 1 - Math.min(1, Math.max(0, (from - radius) / EDGE));
      }
    return gone / (n * n);
  };
  test.each(shipped.themes.map((theme) => [theme.name, theme] as const))('in %s the palest line still reads at 4.5:1, on any screen', (_, theme) => {
    const { surfaces, text } = theme.values.page;
    const radius = holesFor(mostLost(theme));
    for (const density of [1, 1.25, 1.5, 2, 3]) {
      const share = taken(radius, density);
      expect(wornContrast(rgba(text.fg)!, rgba(surfaces.bg)!, share)).toBeGreaterThanOrEqual(4.5);
    }
    expect(LEAST).toBeGreaterThan(4.5);
  });
});

describe('the words about a line', () => {
  const today = now - 3_600_000;
  const line = { writtenBy: 'Rohan', writtenAt: daysAgo(100), confirmedBy: 'Rohan', confirmedAt: daysAgo(100) };
  test('say who wrote it, for whom, when, and who has checked it since', () => {
    expect(lineSaid(line, now)).toBe('You wrote this on 13 Sep');
    expect(lineSaid({ ...line, writtenBy: 'claude-code@rog via Rohan', writtenAt: daysAgo(1), confirmedAt: daysAgo(1) }, now)).toBe('Claude Code wrote this for you yesterday');
    expect(lineSaid({ ...line, confirmedBy: 'Codex via Rohan', confirmedAt: today }, now)).toBe('You wrote this on 13 Sep, and Codex checked it today');
    expect(lineSaid({ ...line, confirmedAt: today }, now)).toBe('You wrote this on 13 Sep, and you checked it today');
    expect(uncheckedFor(daysAgo(100), now)).toBe('Nobody has checked it for 3 months');
    expect(checkedSaid(daysAgo(1), now)).toBe('Last checked yesterday');
  });

  test('say what an AI asks, and what was answered', () => {
    const ask = { kind: 'replace', state: 'waiting', by: 'claude-code@rog via Rohan', at: today } as const;
    expect(askSaid(ask)).toBe('Claude Code wants to change');
    expect(changeSaid({ ...ask, state: 'declined' }, now)).toBe('You said no to Claude Code, who suggested this today');
    expect(changeSaid({ ...ask, state: 'done', by: 'Rohan' }, now)).toBe('You changed this today');
  });

  test('always say who can read the page', () => {
    expect(readersSaid([])).toBe('Only you and your AIs can read this.');
    expect(readersSaid(['Studio'])).toBe('You, your AIs and the members of Studio can read this.');
    expect(readersSaid(['Studio', 'Home', 'Lab'])).toBe('You, your AIs and the members of Studio, Home and Lab can read this.');
  });

  test('a decision says who and when, and its reason is read as plain words', () => {
    expect(decidedSaid({ decidedBy: 'Rohan', at: today }, 'Rohan', now)).toBe('You, today');
    expect(decidedSaid({ decidedBy: 'claude-code@rog', at: daysAgo(1) }, 'Rohan', now)).toBe('Claude Code, yesterday');
    expect(plainWords('## Why\n\n- The **hall** is [free](https://a.b/c)\n- `snake_case` stays, 2 * 3 too\n')).toBe('Why The hall is free snake_case stays, 2 * 3 too');
    expect(plainWords('1. One\n2. Two\\.\n> _Three_')).toBe('One Two. Three');
  });
});

describe('the rows a page of lines keeps', () => {
  const none = new Set<string>();
  const start = rowsFor([], ['a', 'b', 'c'], none);
  test('a line with new words has a new id and the same row, so a caret in it stays', () => {
    const next = rowsFor(start, ['a', 'b2', 'c'], none);
    expect(next.map((r) => [r.key, r.id])).toEqual([['a', 'a'], ['b', 'b2'], ['c', 'c']]); // prettier-ignore
    expect(rowsFor(next, ['a', 'b3', 'c'], none)[1].key).toBe('b');
  });

  test('lines that come and go take nothing from the rows beside them', () => {
    expect(rowsFor(start, ['a', 'c'], none).map((r) => r.key)).toEqual(['a', 'c']);
    expect(rowsFor(start, ['a', 'b', 'c', 'd'], none).map((r) => r.key)).toEqual(['a', 'b', 'c', 'd']);
    expect(rowsFor(start, ['z', 'a', 'b', 'c'], none).map((r) => r.key)).toEqual(['z', 'a', 'b', 'c']);
  });

  test('a row someone is writing in stays when its line goes, in its place', () => {
    const next = rowsFor(start, ['a', 'c'], new Set(['b']));
    expect(next).toEqual([{ key: 'a', id: 'a' }, { key: 'b', id: 'b', gone: true }, { key: 'c', id: 'c' }]);
    // And it goes once what was written is saved or let go.
    expect(rowsFor(next, ['a', 'c', 'd'], none).map((r) => r.key)).toEqual(['a', 'c', 'd']);
  });
});

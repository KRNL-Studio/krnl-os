/* What a person types, against the words of each row. Every word they type must be somewhere in a row, and the row whose own name starts
   with it comes first. */

export type Words = { label: string; note?: string; also?: string };

/** Small letters without accents. Only Latin's: a vowel sign in Hindi is part of the word. */
const plain = (text: string) =>
  text
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .normalize('NFC')
    .toLowerCase();

const LETTER = /[\p{L}\p{M}\p{N}]/u;
/** The best place a word has in a text: 3 at its start, 2 at the start of a word, 1 inside one, 0 nowhere. */
function placeOf(word: string, text: string): number {
  if (!text) return 0;
  if (text.startsWith(word)) return 3;
  let best = 0;
  for (let i = text.indexOf(word, 1); i > 0; i = text.indexOf(word, i + 1)) {
    if (!LETTER.test(text[i - 1])) return 2;
    best = 1;
  }
  return best;
}

const initials = (text: string) =>
  text
    .split(/[^\p{L}\p{M}\p{N}]+/u)
    .map((word) => word[0] ?? '')
    .join('');

/** A row's words as they are compared. A row is asked again at every letter, so they are kept. */
const read = new WeakMap<Words, { name: string; rest: string; short: string }>();
function wordsOf(row: Words) {
  let words = read.get(row);
  if (!words) {
    const name = plain(row.label);
    read.set(row, (words = { name, rest: plain(`${row.note ?? ''} ${row.also ?? ''}`), short: initials(name) }));
  }
  return words;
}

/** How well a row answers, or 0 when it does not. 100 and more means that its name starts with all that was typed. */
function score(row: Words, query: string, words: string[]): number {
  const { name, rest, short } = wordsOf(row);
  let total = name === query ? 200 : name.startsWith(query) ? 100 : 0;
  for (const word of words) {
    const inName = placeOf(word, name);
    // "ni" finds New issue.
    const at = inName ? inName + 3 : placeOf(word, rest) || (word.length > 1 && short.startsWith(word) ? 2 : 0);
    if (!at) return 0;
    total += at;
  }
  return total;
}

/** The rows that answer, the best first and otherwise in the order they came. `sure` are the ones whose name starts with it. */
export function rank<R extends Words>(rows: readonly R[], typed: string): { sure: R[]; others: R[] } {
  const query = plain(typed.trim().replace(/\s+/g, ' '));
  const words = query.split(' ');
  const found = rows
    .map((row) => ({ row, points: score(row, query, words) }))
    .filter(({ points }) => points)
    .sort((a, b) => b.points - a.points);
  const sure = found.filter(({ points }) => points >= 100);
  return { sure: sure.map(({ row }) => row), others: found.slice(sure.length).map(({ row }) => row) };
}

/** An issue's key as people type it: `WR-2`, `wr 2` and `WR2` are one. */
const bare = (key: string) => key.toLowerCase().replace(/[\s-]+/g, '');

/** What a search brought back: the issue whose key was typed, then what is called that, then what only says it somewhere. */
export function namedFirst<R extends Words & { key?: string }>(rows: readonly R[], typed: string): R[] {
  const keyed = rows.filter((row) => row.key && bare(row.key) === bare(typed));
  // Only a name counts here. A project's name beside a row says where it is, not what it is.
  const { sure, others } = rank(
    rows.filter((row) => !keyed.includes(row)).map((row) => ({ label: row.label, row })),
    typed,
  );
  const first = new Set([...keyed, ...sure.map(({ row }) => row), ...others.map(({ row }) => row)]);
  return [...first, ...rows.filter((row) => !first.has(row))];
}

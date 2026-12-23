/** The label on every issue a pin files; the issues list filters on it. */
export const PIN_LABEL = 'pin';
/** The longest issue title a pin files. */
export const TITLE_MAX = 120;

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
/** Trailing full stops, commas and the like are not part of a title; kept only when nothing else is left.
 *  Walked from the end: a pattern ending in `+$` reads a long run of them again from every point in it. */
function tidy(s: string) {
  let end = s.length;
  while (end > 0 && /[\s.,;:]/.test(s[end - 1])) end--;
  return end ? s.slice(0, end) : s;
}
/** Up to the first full stop, question or exclamation mark that ends a sentence: followed by a space and
 *  a capital or a number, or by the end. "1.5", "v2.0" and "e.g. the" do not end one. */
const SENTENCE = /^(.*?[.!?]+["')\]]*)(?=\s+[\p{Lu}\p{N}"'([]|\s*$)/u;

function firstSentence(note: string) {
  // Only the start of the line can become the title, so only the start is read: SENTENCE takes time in the
  // square of a long run of full stops, and the server reads whatever note a member sends. Twice TITLE_MAX
  // keeps every title the same, since one longer than that is cut to TITLE_MAX anyway.
  const line = oneLine(note.trim().split(/\r?\n/, 1)[0] ?? '').slice(0, 2 * TITLE_MAX + 2);
  return SENTENCE.exec(line)?.[1] ?? line;
}

/** Whole words only: the last one that fits, or the whole string when it fits. */
function cutAtWord(s: string, max: number) {
  if (s.length <= max) return s;
  const head = s.slice(0, max);
  // A space right after the limit means the head already ends on a whole word.
  const space = s[max] === ' ' ? max : head.lastIndexOf(' ');
  // One word longer than the limit can only be cut where it is, but not through an emoji.
  return tidy(space > 0 ? head.slice(0, space) : head.replace(/[\uD800-\uDBFF]$/, ''));
}

/** A pin's issue title: the one the person wrote, or else the first sentence of the note. One line, at
 *  most TITLE_MAX characters, cut between words. Empty only when both are empty. */
export function pinTitle(given: string | undefined, note: string): string {
  const own = tidy(oneLine(given ?? ''));
  return cutAtWord(own || tidy(oneLine(firstSentence(note))), TITLE_MAX);
}

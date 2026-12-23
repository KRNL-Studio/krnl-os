import type { Theme } from '@/theme/contract';
import { drawingFor } from './drawings';

/* What a project's print is a drawing of: the first letter or number of its name, or the picture it starts with. */

// Intl.Segmenter is in every current browser but not in this project's TypeScript library.
type Segmenter = new (locale: undefined, options: { granularity: 'grapheme' }) => { segment(text: string): Iterable<{ segment: string }> };

/** The characters as a reader counts them, so a Devanagari letter keeps its vowel sign and an emoji keeps its parts. */
export function characters(text: string): string[] {
  const { Segmenter } = Intl as unknown as { Segmenter?: Segmenter };
  return Segmenter ? Array.from(new Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (part) => part.segment) : [...text];
}

const DRAWABLE = /[\p{L}\p{N}\p{Extended_Pictographic}]/u;
/** Only scripts whose capitals every font has. Georgian's have none in most. */
const HAS_CAPITALS = /[\p{Script=Latin}\p{Script=Greek}\p{Script=Cyrillic}\p{Script=Armenian}]/u;

/** One character to draw for a name. Quotes, brackets and hashes are skipped unless there is nothing else. */
export function initial(name: string): string {
  const all = characters(name.normalize('NFC').trim());
  const first = all.find((c) => DRAWABLE.test(c)) ?? all.find((c) => c.trim()) ?? '';
  return HAS_CAPITALS.test(first) ? characters(first.toLocaleUpperCase())[0] : first;
}

/** The shape of a project's print: one of our drawings, or the character itself. */
export function shapeFor(name: string): string {
  const first = initial(name);
  return drawingFor(first) ?? (first || 'mark');
}

/** The shape under the app at home: the mark, or what the maker of the theme put in its place. Their own drawing is its outlines, as JSON. */
export function homeShape({ own }: Pick<Theme, 'own'>): string {
  const drawing = own?.drawing;
  return !drawing ? 'mark' : 'letter' in drawing ? shapeFor(drawing.letter) : JSON.stringify(drawing);
}

import { drawingFor } from '@/print/app/drawings';
import { DRAWINGS } from '../grammar';
import type { UiCover } from '../schema';

export type Drawing = NonNullable<UiCover['drawing']>;

/** The outlines of a drawing, or nothing for a character. */
export const linesOf = (drawing: Drawing): number[][] | undefined =>
  typeof drawing !== 'string' ? drawing.lines : Object.prototype.hasOwnProperty.call(DRAWINGS, drawing) ? DRAWINGS[drawing] : undefined;

const texts = new Map<string, string>();
/** A drawing by its name, one character, or outlines, as the print takes a shape. */
export function shapeText(drawing: Drawing): string {
  if (typeof drawing !== 'string') return JSON.stringify({ lines: drawing.lines, solid: true });
  const known = texts.get(drawing);
  if (known) return known;
  const lines = linesOf(drawing);
  const text = lines ? JSON.stringify({ lines, solid: true }) : (drawingFor(drawing) ?? drawing);
  texts.set(drawing, text);
  return text;
}

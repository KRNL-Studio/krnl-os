import type { BadgeTone } from '@/components/ui/badge';
import { OPTION_COLOURS } from './presentation';

/**
 * Database select options store a free colour (a hex from the colour picker). Pills use the
 * shared Badge tones, so each option maps to the nearest tone. Non-hex values fall back to neutral.
 */
const palette: [BadgeTone, [number, number, number]][] = [
  ['neutral', [0x8a, 0x84, 0x96]],
  ['info', [0x3b, 0x82, 0xf6]],
  ['done', [0x22, 0xc5, 0x5e]],
  ['progress', [0xea, 0xb3, 0x08]],
  ['blocked', [0xef, 0x44, 0x44]],
  ['review', [0xa8, 0x55, 0xf7]],
  ['accent', [0x63, 0x66, 0xf1]],
  ['teal', [0x14, 0xb8, 0xa6]],
  ['orange', [0xf9, 0x73, 0x16]],
  ['pink', [0xec, 0x48, 0x99]],
];

function hexRgb(color: string | undefined): [number, number, number] | null {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec((color ?? '').trim());
  if (!match) return null;
  const hex = match[1].length === 3 ? [...match[1]].map((c) => c + c).join('') : match[1];
  const n = parseInt(hex, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/**
 * The Badge tone for an option's colour. One of the editor's ten swatches takes the swatch's own tone, so a pill on
 * a board, a calendar or the table's canvas is the same colour. Any other hex goes to the nearest Badge tone.
 */
export function optionTone(color: string | undefined): BadgeTone {
  const swatch = OPTION_COLOURS.find((c) => c.hex.toLowerCase() === color?.trim().toLowerCase());
  if (swatch) return swatch.tone;
  const value = hexRgb(color);
  if (!value) return 'neutral';
  let best: BadgeTone = 'neutral';
  let distance = Infinity;
  for (const [tone, reference] of palette) {
    const d = (value[0] - reference[0]) ** 2 + (value[1] - reference[1]) ** 2 + (value[2] - reference[2]) ** 2;
    if (d < distance) {
      distance = d;
      best = tone;
    }
  }
  return best;
}

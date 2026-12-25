/// <reference lib="webworker" />
import type { Field } from './field';
import { strips, type Colours, type Sheet } from './still';

/** A print to paint, and what it is known by. */
export type Order = { id: number; look: Colours; field: Field; sheet: Sheet };
export type Painted = { id: number; picture: Blob | null };

/* Paints prints away from the page, so a wall of them never holds up a scroll or a press. */
self.onmessage = async ({ data: { id, look, field, sheet } }: MessageEvent<Order>) => {
  const canvas = new OffscreenCanvas(sheet.width, sheet.height);
  const g = canvas.getContext('2d', { willReadFrequently: true });
  let picture: Blob | null = null;
  if (g) {
    g.fillStyle = look.bg;
    g.fillRect(0, 0, sheet.width, sheet.height);
    for (const _ of strips(g, look, field, sheet)) void _;
    picture = await canvas.convertToBlob({ type: 'image/webp', quality: 0.9 }).catch(() => null);
  }
  self.postMessage({ id, picture } satisfies Painted);
};

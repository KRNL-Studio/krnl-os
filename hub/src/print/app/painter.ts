import type { Field } from './field';
import type { Colours, Sheet } from './still';
import type { Order, Painted } from './still.worker';

export type Painter = { paint: (look: Colours, field: Field, sheet: Sheet) => Promise<Blob | null>; close: () => void };

/** Someone to paint prints away from the page, or null where the browser has no such thing. Nothing comes back for a print it could
 *  not make. */
export function openPainter(): Painter | null {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  const worker = new Worker(new URL('./still.worker.ts', import.meta.url), { type: 'module' });
  const waiting = new Map<number, (picture: Blob | null) => void>();
  let next = 0;
  let broken = false;
  const giveUp = () => {
    broken = true;
    waiting.forEach((done) => done(null));
    waiting.clear();
  };
  worker.onmessage = ({ data: { id, picture } }: MessageEvent<Painted>) => {
    waiting.get(id)?.(picture);
    waiting.delete(id);
  };
  worker.onerror = giveUp;
  return {
    paint: (look, field, sheet) =>
      new Promise((done) => {
        if (broken) return done(null);
        const id = next++;
        waiting.set(id, done);
        // Only what a print is made of goes across: a theme's look may carry more.
        const { deep, ink, hot, figure, bg } = look;
        worker.postMessage({ id, look: { deep, ink, hot, figure, bg }, field, sheet } satisfies Order, [field.data.buffer]);
      }),
    close: () => {
      worker.terminate();
      giveUp();
    },
  };
}

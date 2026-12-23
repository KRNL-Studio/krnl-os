# The living print

The KRNL mark drawn as a halftone on the graphics card, lit from its centre. Plain TypeScript and WebGL2, with no library and
no React outside `react.ts`. The home page uses it. It is made to be used elsewhere too.

## Put one on a page

```tsx
import { rest, turnInks } from '@/print';
import { useLoop, usePrint } from '@/print/react';
import '@/print/print.css';

const loop = useLoop();
const host = useRef<HTMLDivElement>(null);
usePrint(loop, host, 'mark', (print, tick) => {
  const { width, height } = print;
  const live = print.draw(rest(palette, { width, height, time: tick.time, zoom: 2, spread: height }));
  return live && 'drift';
});
return (
  <div ref={host} className="print" aria-hidden="true">
    <div className="print-still" />
  </div>
);
```

The host needs a size, and a parent it can fill. `print-still` is the picture that stands in, so give it a background.
A frame returns `true` for another frame, `'drift'` for one only while the page still drifts, and `false` when it is done.

## What it takes care of

- One loop for the page. It asks for a frame only when something on the screen has something to draw.
- Prints are made one at a time, ahead of time, while nobody touches the page and nothing on it moves. Some browsers build a
  shader on the thread that puts frames on the screen, and that takes a tenth of a second on a weak laptop. The first print is
  timed. Where it was slow, one that comes into view during a scroll shows its still picture (`held`) until there is a pause,
  and then fades in over it.
- The resolution steps down when frames run long and back up when there is room (`governor.ts`).
- No WebGL2, less motion, less data, a lost graphics card or a device that cannot keep up: the still picture shows.
- Everything is given back on unmount.

## Cheap to draw

- The noise and the outlines of the hills are worked out once (`noise.ts`) and read as pictures. The ridges come from `field.bin`.
- `textureLod` everywhere: a halftone has no use for smaller copies of a picture, and asking for one costs time.

## A drawing of your own

`createPlatePrint` in `print.ts` takes a `Plate`: a fragment shader, and what it keeps on the graphics card. The app's print
(`app/`) is one. It holds still by itself (`calm`), and hears when the device cannot keep up (`onSlow`).

## Files that are made

- `field.bin`: how far each point is from the nearest ridge. `npx tsx scripts/print-field.ts` makes it from
  `src/shell/mark.ts`.
- `src/pages/landing/stills/`: the home page's still pictures. `npx tsx scripts/print-stills.ts` draws them with these shaders.

A test fails when either is out of date.

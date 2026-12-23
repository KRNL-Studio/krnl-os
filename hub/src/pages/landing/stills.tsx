import { memo } from 'react';
import type { Ink } from '@/print';
import type { Inks } from './themes';

/* The still pictures, for anyone who gets no moving print: no WebGL2, less motion, less data, or a graphics card that was taken away.
   scripts/print-stills.ts draws them with the real shaders in three plain colours, one for each ink, and the filters here put the
   theme's own inks in. So one set of pictures serves all six themes. landing.css shows them. */

type StillName = 'hero' | 'app' | 'end' | 'scene' | 'morning' | 'afternoon' | 'evening' | 'me' | 'team' | 'project';

/** `off` keeps a picture ready behind the one that shows. */
export function Still({ of, off }: { of: StillName; off?: boolean }) {
  return <div className="print-still" data-of={of} data-off={off || undefined} />;
}

const row = (...n: number[]) => n.map((v) => +v.toFixed(4)).join(' ');

/** Red, green and blue in the picture become `r`, `g` and `b`, over `bg`. */
const spread = (bg: Ink, r: Ink, g: Ink, b: Ink) =>
  [0, 1, 2].map((i) => row(r[i] - bg[i], g[i] - bg[i], b[i] - bg[i], 0, bg[i])).join(' ') + ' 0 0 0 1 0';

/** One channel of the picture as an ink on white: 1 is bare paper. */
const layer = (channel: number, ink: Ink) =>
  [0, 1, 2]
    .map((i) => {
      const n = [0, 0, 0, 0, ink[i]];
      n[channel] = 1 - ink[i];
      return row(...n);
    })
    .join(' ') + ' 0 0 0 1 0';

export const Tints = memo(function Tints({ inks, panel }: { inks: Inks; panel: Inks }) {
  const { bg, ink, hot, chalk, paper, two, three } = inks;
  return (
    <svg className="paths" aria-hidden="true">
      <filter id="tint-mark" colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
        <feColorMatrix values={spread(bg, ink, hot, chalk)} />
      </filter>
      <filter id="tint-app" colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
        <feColorMatrix values={spread(panel.bg, panel.ink, panel.hot, panel.chalk)} />
      </filter>
      <filter id="tint-day" colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
        <feColorMatrix values={spread(bg, ink, hot, paper)} />
      </filter>
      <filter id="tint-people" colorInterpolationFilters="sRGB" x="0" y="0" width="100%" height="100%">
        <feColorMatrix in="SourceGraphic" values={layer(0, ink)} result="one" />
        <feColorMatrix in="SourceGraphic" values={layer(1, two)} result="two" />
        <feColorMatrix in="SourceGraphic" values={layer(2, three)} result="three" />
        <feBlend in="one" in2="two" mode="multiply" result="both" />
        <feBlend in="both" in2="three" mode="multiply" />
        <feColorMatrix
          values={[row(paper[0], 0, 0, 0, 0), row(0, paper[1], 0, 0, 0), row(0, 0, paper[2], 0, 0), '0 0 0 1 0'].join(
            ' ',
          )}
        />
      </filter>
    </svg>
  );
});

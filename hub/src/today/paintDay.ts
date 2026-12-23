/* The day as a drawing: a screen of dots that stands higher where more happened, or plain bars in a theme without art. It is drawn
   once for a day, a size and a colour. Moving through the day only slides what is already here. */

export type Strip = {
  width: number;
  height: number;
  /** The dots' pitch, finer on a phone. */
  cell: number;
  plain: boolean;
  /** How high the day stands at a place along the strip, both from 0 to 1. */
  high: (along: number) => number;
  /** Where now is along the strip. Nothing has happened after it. */
  now: number;
};

const clamp = (v: number) => Math.min(1, Math.max(0, v));

/** Every dot or bar as one shape, so a new colour is one fill. `faint` is the day as it looks ahead of the hand. */
export function shapeOf({ width, height, cell, plain, high, now }: Strip, faint: boolean): Path2D {
  const path = new Path2D();
  if (plain) {
    const slots = Math.max(1, Math.floor(width / 7));
    const step = width / slots;
    for (let i = 0; i < slots; i++) {
      const along = (i + 0.5) / slots;
      const tall = along > now ? 1 : Math.max(2, high(along) * height);
      if (!faint && along > now) break;
      path.roundRect(i * step, height - tall, step - 2, tall, Math.min(2, tall / 2));
    }
    return path;
  }
  const half = cell / 2;
  // A little short of the top, so the highest hour ends in a peak and is not cut flat.
  const levels: number[] = [];
  for (let i = 0; i <= Math.ceil(width / half); i++) levels.push(0.88 * high((i * half) / width));
  for (let row = 0, y = height - half; y > 0; y -= half, row++) {
    const up = 1 - (y + half) / height;
    for (let i = row % 2; i * half < width; i += 2) {
      const x = i * half;
      const ahead = x / width > now;
      if (ahead && (!faint || row > 1)) continue;
      const ink = ahead ? 0.04 : clamp((levels[i] + 0.05 - up) * 2.2 + 0.16) * (faint ? 0.36 : 1);
      if (ink < 0.03) continue;
      const r = half * Math.sqrt(ink) * 0.96;
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, 7);
    }
  }
  return path;
}

/** Fill a shape on a canvas, in the colour the canvas has. */
export function paint(canvas: HTMLCanvasElement, shape: Path2D, { width, height }: Pick<Strip, 'width' | 'height'>, colour: string) {
  const sharp = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * sharp);
  canvas.height = Math.round(height * sharp);
  const g = canvas.getContext('2d');
  if (!g) return;
  g.scale(sharp, sharp);
  g.fillStyle = colour;
  g.fill(shape);
}

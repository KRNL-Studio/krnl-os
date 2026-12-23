/** How much of something is done: full dots up to the share, thinning out where it ends, and specks after it. In the canvas's own two
 *  colours: `color` for what is done and `accent-color` for the rest. */
export function paintAmount(canvas: HTMLCanvasElement, share: number, cell = 6) {
  const { clientWidth: width, clientHeight: height } = canvas;
  const sharp = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * sharp);
  canvas.height = Math.round(height * sharp);
  const g = canvas.getContext('2d');
  if (!g || !width) return;
  g.scale(sharp, sharp);
  const [done, rest] = [new Path2D(), new Path2D()];
  const half = cell / 2;
  for (let row = 0, y = half; y < height; y += half, row++)
    for (let x = (row % 2) * half + 2; x < width; x += cell) {
      const over = Math.min(1, Math.max(0, share && (share - x / width) * 5 + 0.5));
      const r = half * Math.sqrt(0.07 + 0.93 * over);
      const path = over > 0.005 ? done : rest;
      path.moveTo(x + r, y);
      path.arc(x, y, r, 0, 7);
    }
  const { color, accentColor } = getComputedStyle(canvas);
  g.fillStyle = color;
  g.fill(done);
  g.fillStyle = accentColor;
  g.fill(rest);
}

/* Points along the mark's ridges, worked out from their path data. No DOM, so the build script, the tests and a
   page drawn on the server all get the same answer. It reads the three commands the mark uses: M, Q and L. */

type Point = { x: number; y: number };

export type Ridge = {
  length: number;
  /** The point `distance` along the ridge from its start. */
  at(distance: number): Point;
};

const STEPS = 64;

export function ridge(d: string): Ridge {
  const points: Point[] = [];
  let pen: Point = { x: 0, y: 0 };
  for (const [, command, rest] of d.matchAll(/([MQL])([^MQL]*)/g)) {
    const n = rest
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (command === 'M') {
      pen = { x: n[0], y: n[1] };
      points.push(pen);
    } else if (command === 'L') {
      pen = { x: n[0], y: n[1] };
      points.push(pen);
    } else {
      const from = pen;
      const [cx, cy, x, y] = n;
      for (let i = 1; i <= STEPS; i++) {
        const t = i / STEPS;
        const u = 1 - t;
        points.push({ x: u * u * from.x + 2 * u * t * cx + t * t * x, y: u * u * from.y + 2 * u * t * cy + t * t * y });
      }
      pen = { x, y };
    }
  }
  return along(points);
}

/** A run of points as something to go along. */
export function along(points: readonly Point[]): Ridge {
  const lengths = [0];
  for (let i = 1; i < points.length; i++)
    lengths.push(lengths[i - 1] + Math.hypot(points[i].x - points[i - 1].x, points[i].y - points[i - 1].y));
  const length = lengths[lengths.length - 1];
  return {
    length,
    at(distance) {
      const s = Math.min(length, Math.max(0, distance));
      let low = 0;
      let high = lengths.length - 1;
      while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (lengths[middle] <= s) low = middle;
        else high = middle;
      }
      const k = (s - lengths[low]) / (lengths[high] - lengths[low] || 1);
      const a = points[low];
      const b = points[high];
      return { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
    },
  };
}

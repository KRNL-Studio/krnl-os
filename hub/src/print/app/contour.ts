/** The closed outlines of where a square grid of values is below `level`, as runs of x and y, the longest first. Outside the grid
 *  nothing is. */
export function contours(value: (x: number, y: number) => number, size: number, level: number): number[][] {
  const wide = size + 2;
  const grid = new Float32Array(wide * wide).fill(Infinity);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) grid[(y + 1) * wide + x + 1] = value(x, y);
  /** From each side of a square that an outline leaves by, to the side of the next one. A side is known by its first corner. */
  const next = new Map<number, number>();
  for (let y = 0; y < wide - 1; y++)
    for (let x = 0; x < wide - 1; x++) {
      const at = y * wide + x;
      const corners = [at, at + 1, at + wide + 1, at + wide].map((k) => grid[k] < level);
      if (corners[0] === corners[1] && corners[1] === corners[2] && corners[2] === corners[3]) continue;
      const sides = [2 * at, 2 * (at + 1) + 1, 2 * (at + wide), 2 * at + 1];
      // Going round a square, each run of corners inside is cut off by one line, from where the run ends to where it began.
      for (let i = 0; i < 4; i++) {
        if (corners[i] || !corners[(i + 1) % 4]) continue;
        let end = (i + 1) % 4;
        while (corners[(end + 1) % 4]) end = (end + 1) % 4;
        next.set(sides[end], sides[i]);
      }
    }
  const point = (side: number): [number, number] => {
    const a = side >> 1;
    const down = side & 1;
    const [from, to] = [grid[a], grid[down ? a + wide : a + 1]];
    const part = from === Infinity ? 1 : to === Infinity ? 0 : (level - from) / (to - from);
    return [(a % wide) - 1 + (down ? 0 : part), Math.floor(a / wide) - 1 + (down ? part : 0)];
  };
  const found: { line: number[]; length: number }[] = [];
  while (next.size) {
    const line: number[] = [];
    let length = 0;
    for (let side = next.keys().next().value; side !== undefined; ) {
      const [x, y] = point(side);
      if (line.length) length += Math.hypot(x - line[line.length - 2], y - line[line.length - 1]);
      line.push(x, y);
      const after = next.get(side);
      next.delete(side);
      side = after !== undefined && next.has(after) ? after : undefined;
    }
    found.push({ line, length });
  }
  return found.sort((a, b) => b.length - a.length).map(({ line }) => line);
}

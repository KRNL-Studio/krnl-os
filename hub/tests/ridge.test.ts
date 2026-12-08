// The texture's pure parts (docs/design/kernel-ui-spec.md 5.3 and 5.6): the ridge field is a line screen on our own
// ridges, not a threshold matrix, and the masks keep text areas clear.
import { describe, expect, test } from 'vitest';
import {
  cellSize,
  drawField,
  grainTile,
  GRAIN_TILE,
  hash3,
  layoutField,
  maskAt,
  footOrigin,
  origin,
  SPACING,
  stepState,
  valueNoise,
  litCells,
  parseInk,
  revealOrder,
  ringIndex,
  type Field,
} from '../src/components/texture/ridge';

const W = 1200;
const H = 200;

function draw(field: Field, step = 0) {
  const lit = new Uint8Array(field.cols * field.rows);
  const { s, t } = stepState(field, step);
  const count = drawField(field, s, t, lit);
  return { lit, count };
}

const centre = (field: Field, idx: number): [number, number] => {
  const i = idx % field.cols;
  const j = (idx - i) / field.cols;
  return [((i + 0.5) * field.cd) / field.k, ((j + 0.5) * field.cd) / field.k];
};

describe('cells', () => {
  test('every cell is a whole number of device pixels, never under 2', () => {
    expect(cellSize(1)).toBe(3);
    expect(cellSize(1.25)).toBe(4);
    expect(cellSize(1.5)).toBe(5);
    expect(cellSize(2)).toBe(6);
    expect(cellSize(0.5)).toBe(2);
  });

  test('the backing store has one pixel per cell and covers the field', () => {
    const f = layoutField({ surface: 'band', width: W, height: H, k: 1.25 });
    expect(f.cols).toBe(Math.ceil((W * 1.25) / 4));
    expect((f.cols * f.cd) / f.k).toBeGreaterThanOrEqual(W);
    expect((f.rows * f.cd) / f.k).toBeGreaterThanOrEqual(H);
  });
});

describe('noise and hash', () => {
  test('are deterministic and bounded', () => {
    expect(hash3(1, 2, 3, 4)).toBe(hash3(1, 2, 3, 4));
    expect(hash3(1, 2, 3, 4)).not.toBe(hash3(1, 2, 3, 5));
    for (let n = 0; n < 500; n++) {
      const h = hash3(n, n * 7, n * 13);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
      const v = valueNoise(n * 0.37, n * 0.11, n * 0.05);
      expect(v).toBeGreaterThanOrEqual(-0.5);
      expect(v).toBeLessThan(0.5);
    }
  });

  test('noise is continuous: close points give close values', () => {
    for (let n = 0; n < 100; n++) {
      const x = n * 0.731;
      expect(Math.abs(valueNoise(x, 2.2, 0) - valueNoise(x + 0.001, 2.2, 0))).toBeLessThan(0.01);
    }
  });
});

describe('the ridge field', () => {
  const field = layoutField({ surface: 'band', width: W, height: H, k: 2, seed: 7 });
  const { lit, count } = draw(field);

  test('draws something, but only a light share of the field', () => {
    expect(count).toBeGreaterThan(200);
    expect(count / lit.length).toBeLessThan(0.15);
  });

  test('lit cells cluster on circles round the origin', () => {
    const [ox, oy] = origin(W);
    let cx = 0;
    let cy = 0;
    for (let idx = 0; idx < lit.length; idx++) {
      if (!lit[idx]) continue;
      const [x, y] = centre(field, idx);
      const a = (2 * Math.PI * (Math.hypot(x - ox, y - oy) % SPACING)) / SPACING;
      cx += Math.cos(a);
      cy += Math.sin(a);
    }
    expect(Math.hypot(cx, cy) / count).toBeGreaterThan(0.6);
  });

  test('has no exact period of 4 or 8 cells in either axis', () => {
    for (const p of [4, 8]) {
      let sameX = 0;
      let sameY = 0;
      let pairsX = 0;
      let pairsY = 0;
      for (let j = 0; j < field.rows; j++) {
        for (let i = 0; i < field.cols; i++) {
          const a = lit[j * field.cols + i];
          if (i + p < field.cols && (a || lit[j * field.cols + i + p])) {
            pairsX++;
            if (a === lit[j * field.cols + i + p]) sameX++;
          }
          if (j + p < field.rows && (a || lit[(j + p) * field.cols + i])) {
            pairsY++;
            if (a === lit[(j + p) * field.cols + i]) sameY++;
          }
        }
      }
      // Among pairs where either cell is lit, a period would make every pair match.
      expect(sameX / pairsX).toBeLessThan(0.8);
      expect(sameY / pairsY).toBeLessThan(0.8);
    }
  });

  test('has zero lit cells where the mask is 0', () => {
    let checked = 0;
    for (let idx = 0; idx < lit.length; idx++) {
      const [x, y] = centre(field, idx);
      if (maskAt({ surface: 'band', width: W, height: H }, x, y) === 0) {
        checked++;
        expect(lit[idx]).toBe(0);
      }
    }
    expect(checked).toBeGreaterThan(lit.length / 3);
  });

  test('is the same for the same seed and step, and moves on the next step', () => {
    expect(draw(field).lit).toEqual(lit);
    const next = draw(field, 1).lit;
    let changed = 0;
    for (let n = 0; n < lit.length; n++) if (next[n] !== lit[n]) changed++;
    expect(changed).toBeGreaterThan(0);
    // One cell of drift moves each ridge's two edges, not the whole picture.
    expect(changed).toBeLessThan(2 * count);
  });

  test('drifts outwards one cell per step', () => {
    const a = stepState(field, 1);
    expect(a.s * SPACING).toBeCloseTo(field.cd / field.k, 5);
    expect(stepState(field, 0).s).toBe(0);
  });

  test('a redraw reuses its buffers', () => {
    const coarse = field.coarse;
    draw(field, 3);
    expect(field.coarse).toBe(coarse);
  });
});

describe('masks', () => {
  const band = { surface: 'band' as const, width: W, height: H };

  test('band: opaque near the top-right corner, clear far from it, faded at the foot', () => {
    expect(maskAt(band, W - 10, 40)).toBe(1);
    expect(maskAt(band, W - 700, 40)).toBe(0);
    expect(maskAt(band, W - 10, 0)).toBe(0);
    expect(maskAt(band, W - 10, 12)).toBeCloseTo(0.5, 1);
    expect(maskAt(band, W - 10, H - 1)).toBeLessThan(0.05);
    expect(maskAt(band, W - 10, H - 32)).toBeCloseTo(0.5, 1);
  });

  test('empty: gone by its clear line', () => {
    const empty = { surface: 'empty' as const, width: W, height: 600, clearTo: 300 };
    expect(maskAt(empty, W - 10, 300)).toBe(0);
    expect(maskAt(empty, W - 10, 400)).toBe(0);
    expect(maskAt(empty, W - 10, 100)).toBe(1);
    expect(maskAt(empty, W - 10, 0)).toBe(0);
  });

  test('chrome: clear round the form, opaque at the edges, rising in between', () => {
    const chrome = { surface: 'chrome' as const, width: 1440, height: 900 };
    expect(maskAt(chrome, 720, 450)).toBe(0);
    expect(maskAt(chrome, 720 + 239, 450)).toBe(0);
    expect(maskAt(chrome, 720 + 381, 450)).toBe(1);
    expect(maskAt(chrome, 0, 0)).toBe(1);
    const mid = maskAt(chrome, 720 + 310, 450);
    expect(mid).toBeGreaterThan(0.3);
    expect(mid).toBeLessThan(0.7);
  });
});

describe('the sidebar foot', () => {
  const foot = { surface: 'foot' as const, width: 240, height: 224 };

  test('clear at its top edge, opaque over its lower third', () => {
    expect(maskAt(foot, 120, 0)).toBe(0);
    expect(maskAt(foot, 120, 74)).toBeCloseTo(0.5, 1);
    expect(maskAt(foot, 120, 160)).toBe(1);
    expect(maskAt(foot, 120, 223)).toBe(1);
  });

  test('rings round a point beyond its bottom right, so the print gathers in that corner', () => {
    expect(footOrigin(240, 224)).toEqual([280, 284]);
    const field = layoutField({ ...foot, k: 2 });
    const { lit, count } = draw(field);
    expect(count).toBeGreaterThan(0);
    let top = 0;
    let corner = 0;
    for (let idx = 0; idx < lit.length; idx++) {
      if (!lit[idx]) continue;
      const [x, y] = centre(field, idx);
      if (y < 40) top++;
      if (x > 120 && y > 112) corner++;
    }
    expect(top).toBe(0);
    expect(corner).toBeGreaterThan(count / 2);
  });
});

describe('grain', () => {
  test('a 128 tile, about half ink, the same every time', () => {
    const tile = grainTile();
    expect(tile.length).toBe(GRAIN_TILE * GRAIN_TILE);
    let on = 0;
    for (const a of tile) if (a > 0) on++;
    expect(on / tile.length).toBeGreaterThan(0.45);
    expect(on / tile.length).toBeLessThan(0.55);
    expect(grainTile()).toEqual(tile);
  });
});

describe('ink', () => {
  test('reads the token in the forms getComputedStyle gives', () => {
    expect(parseInk(' #b8b4aa')).toEqual([0xb8, 0xb4, 0xaa]);
    expect(parseInk('#fff')).toEqual([255, 255, 255]);
    expect(parseInk('rgb(111, 107, 98)')).toEqual([111, 107, 98]);
  });
});

describe('the agent glyph', () => {
  test('rings round the same top-right origin', () => {
    expect(ringIndex(3, 0)).toBe(1);
    expect(ringIndex(0, 3)).toBe(6);
  });

  test('the three phases light every cell once', () => {
    const all = [0, 1, 2].flatMap((p) => litCells(p).map(([i, j]) => `${i},${j}`));
    expect(all).toHaveLength(16);
    expect(new Set(all).size).toBe(16);
    expect(litCells(0).length).toBeGreaterThan(0);
  });
});

describe('the cold start', () => {
  test('lights from the top right to the bottom left', () => {
    const n = 11;
    const order = revealOrder(n);
    expect(Math.min(...order)).toBeCloseTo(0, 5);
    expect(Math.max(...order)).toBeCloseTo(1, 5);
    expect(order[n - 1]).toBeLessThan(0.15);
    expect(order[(n - 1) * n]).toBeGreaterThan(0.85);
  });
});

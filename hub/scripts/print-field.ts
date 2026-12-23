// Works out the distance field of the mark's ridges and writes src/print/field.bin, which every print is drawn from.
// Run it after changing a ridge in src/shell/mark.ts or the field's size in src/print/fieldFormat.ts:
//   npx tsx scripts/print-field.ts
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { FIELD, packField } from '../src/print/fieldFormat';
import { ridge } from '../src/print/path';
import { MARK } from '../src/shell/mark';

/** How far apart the points along each ridge are, in the mark's units. */
const STEP = 0.125;
/** Past this distance nothing reads which ridge is nearest, so the file keeps zeros there and packs smaller. */
const NEAR = 13;
/** Past this far from the middle (1 is the mark's own outline) the shader draws rings by sums alone and never reads the
 *  field, so it holds one flat distance there. */
const EDGE = 1.5;
const FLAT = 60;

export function buildField(): Uint8Array {
  const { width, height, origin, size } = FIELD;
  const count = width * height;
  const xs: number[] = [];
  const ys: number[] = [];
  const ts: number[] = [];
  const ids: number[] = [];
  [...MARK.ridges, MARK.accentRidge].forEach((d, id) => {
    const path = ridge(d);
    for (let s = 0; s <= path.length; s += STEP) {
      const { x, y } = path.at(s);
      xs.push(x);
      ys.push(y);
      ts.push(s / path.length);
      ids.push(id);
    }
  });

  const steps = new Int32Array(count);
  const t = new Uint8Array(count);
  const id = new Uint8Array(count);
  for (let y = 0, i = 0; y < height; y++) {
    for (let x = 0; x < width; x++, i++) {
      const px = origin[0] + (x * size[0]) / width;
      const py = origin[1] + (y * size[1]) / height;
      if (Math.hypot((px - 97) / 99, (py - 117) / 97) > EDGE) {
        steps[i] = FLAT * FIELD.steps;
        continue;
      }
      let best = Infinity;
      let near = 0;
      for (let n = 0; n < xs.length; n++) {
        const square = (px - xs[n]) ** 2 + (py - ys[n]) ** 2;
        if (square < best) {
          best = square;
          near = n;
        }
      }
      const distance = Math.sqrt(best);
      steps[i] = Math.round(distance * FIELD.steps);
      if (distance > NEAR) continue;
      t[i] = Math.round(ts[near] * 255);
      id[i] = ids[near];
    }
  }
  return packField(steps, t, id);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const packed = deflateRawSync(buildField(), { level: 9 });
  writeFileSync(new URL('../src/print/field.bin', import.meta.url), packed);
  console.log(`✓ src/print/field.bin, ${packed.length} bytes`);
}

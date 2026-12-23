// Draws the home page's still pictures with the real shaders, for anyone who gets no moving print. Each ink is one plain colour
// (red, green, blue), and src/pages/landing/stills.tsx turns those into the theme's own, so one set serves all six themes.
// Run it after changing a shader, a pose or the field. A test fails until you have.
// It uses the installed Chrome (PLAYWRIGHT_CHANNEL=chromium for Playwright's own), and fetches an image encoder for the moment it is needed (sharp-cli, through npx).
//   npx tsx scripts/print-stills.ts
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import type { Plate } from '../src/print/surface';
import type { Ink, Palette } from '../src/print/ink';
import { hillOutlines, noiseGrid } from '../src/print/noise';
import { hero } from '../src/print/scenes';
import { FRAGMENT, VERTEX, type Drawing, type Values } from '../src/print/shaders';
import { crowd } from '../src/pages/landing/crowd';

const FOLDER = new URL('../src/pages/landing/stills/', import.meta.url);
const FIELD_FILE = new URL('../src/print/field.bin', import.meta.url);
/** Device pixels for each CSS pixel. The dots are nine pixels apart, so the full one is sharp on any screen. The half is for a
 *  picture that only stands in until the print is ready. */
const SIZES = [
  { suffix: '', type: 'avif', ratio: 1.5 },
  { suffix: '-half', type: 'png', ratio: 0.75 },
];

const plain: Palette = {
  bg: [0, 0, 0],
  deep: [0.34, 0, 0],
  ink: [1, 0, 0],
  hot: [0, 1, 0],
  chalk: [0, 0, 1],
  paper: [0, 0, 1],
};
/** On paper an ink takes one colour away, so where two prints cross both are gone. */
const people: Record<'ink' | 'two' | 'three' | 'paper', Ink> = {
  ink: [0, 1, 1],
  two: [1, 0, 1],
  three: [1, 1, 0],
  // A little past white, so the grain never shows on bare paper and the picture has no edge on the page.
  paper: [1.06, 1.06, 1.06],
};

type Picture<D extends Drawing = Drawing> = { drawing: D; width: number; height: number; values: Values[D] };

const day = (at: number): Picture<'day'> => ({
  drawing: 'day',
  width: 1280,
  height: 720,
  // The sun is the control, so the page puts it in.
  values: { ...plain, time: 6, day: at, sun: [-9, -9], cell: 6 },
});
const sheet = (team: number, share: number): Picture<'people'> => {
  const width = 1920;
  const height = 940;
  return { drawing: 'people', width, height, values: { ...people, ...crowd(width, height, team, share, false) } };
};
const wide = { width: 1800, height: 900 };

export const PICTURES: Record<string, Picture> = {
  hero: {
    drawing: 'mark',
    ...wide,
    values: hero(plain, {
      ...wide,
      time: 6,
      reveal: 1,
      dive: 0,
      press: 0,
      light: [wide.width / 2 + 60, 330],
      lens: 0.42,
    }),
  },
  morning: day(0.16),
  afternoon: day(0.5),
  evening: day(0.84),
  me: sheet(0, 0),
  team: sheet(1, 0),
  project: sheet(0, 1),
};

/** Changes whenever the pictures should be drawn again. */
export const madeFrom = () =>
  createHash('sha256')
    .update(JSON.stringify([SIZES, VERTEX, FRAGMENT, PICTURES]))
    .update(readFileSync(FIELD_FILE))
    .update(noiseGrid())
    .update(new Uint8Array(hillOutlines().buffer))
    .digest('hex')
    .slice(0, 16);

async function main() {
  const { build } = await import('esbuild');
  const { chromium } = await import('playwright');
  const bundle = await build({
    stdin: {
      contents: `export { Surface } from './src/print/surface'; export { unpackField } from './src/print/fieldFormat';`,
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    write: false,
    format: 'iife',
    globalName: 'print',
  });
  type Module = typeof import('../src/print/surface') & typeof import('../src/print/fieldFormat');
  const field = inflateRawSync(readFileSync(FIELD_FILE)).toString('base64');
  const work = mkdtempSync(path.join(tmpdir(), 'print-stills-'));
  const browser = await chromium.launch({
    channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome',
    args:
      process.platform === 'darwin'
        ? ['--use-angle=metal']
        : ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ content: bundle.outputFiles[0].text });
    for (const [name, picture] of Object.entries(PICTURES)) {
      const plate: Plate = { fragment: FRAGMENT[picture.drawing], picture: picture.drawing === 'day' ? 'hills' : 'field' };
      const pngs = await page.evaluate(
        async ({ picture: { drawing, width, height, values }, plate, packed, ratios }) => {
          const { Surface, unpackField } = (globalThis as unknown as { print: Module }).print;
          const surface = Surface.create(document, plate, true);
          if (!surface) throw new Error('This browser has no WebGL2');
          surface.prepare(unpackField(Uint8Array.from(atob(packed), (c) => c.charCodeAt(0))));
          while (surface.check() === null) await new Promise((done) => setTimeout(done, 10));
          if (!surface.check()) throw new Error(`The ${drawing} shader did not compile`);
          const urls = ratios.map((ratio) => {
            surface.draw(width, height, ratio, values);
            return surface.canvas.toDataURL('image/png');
          });
          surface.dispose();
          return urls.map((url) => url.split(',')[1]);
        },
        { picture, plate, packed: field, ratios: SIZES.map((size) => size.ratio) },
      );
      SIZES.forEach(({ suffix }, i) =>
        writeFileSync(path.join(work, `${name}${suffix}.png`), Buffer.from(pngs[i], 'base64')),
      );
    }
    const convert = (names: string[], settings: string[]) => {
      const files = names.map((name) => path.join(work, `${name}.png`));
      execFileSync('npx', ['--yes', 'sharp-cli@5', '-i', ...files, '-o', fileURLToPath(FOLDER), ...settings], {
        stdio: ['ignore', 'ignore', 'inherit'],
      });
    };
    // The colours stand for inks, so they are kept at full resolution (4:4:4). The day has far more dots, and they hide more.
    const avif = (quality: string) => ['-f', 'avif', '-q', quality, '--chromaSubsampling', '4:4:4', '--effort', '6'];
    const names = Object.keys(PICTURES);
    const isDay = (name: string) => PICTURES[name].drawing === 'day';
    convert(
      names.filter((name) => !isDay(name)),
      avif('38'),
    );
    convert(names.filter(isDay), avif('28'));
    // A stand-in turns up in the middle of a scroll. In sixteen colours it unpacks in a quarter of the time an avif takes.
    convert(
      names.map((name) => `${name}-half`),
      ['-f', 'png', '--palette', '--colours', '16', '--dither', '0', '--compressionLevel', '9'],
    );
  } finally {
    await browser.close();
    rmSync(work, { recursive: true });
  }
  writeFileSync(new URL('made-from.txt', FOLDER), `${madeFrom()}\n`);
  for (const name of Object.keys(PICTURES))
    for (const { suffix, type } of SIZES) {
      const file = `${name}${suffix}.${type}`;
      console.log(`${file} ${(statSync(new URL(file, FOLDER)).size / 1000).toFixed(1)} kB`);
    }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();

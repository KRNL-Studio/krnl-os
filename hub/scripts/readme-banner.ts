// Draws the banner at the top of the README with the home page's own print: docs/brand/banner-light.webp and banner-dark.webp.
// It uses the installed Chrome (PLAYWRIGHT_CHANNEL=chromium for Playwright's own).
//   npx tsx scripts/readme-banner.ts
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { ink, type Palette } from '../src/print/ink';
import { rest } from '../src/print/scenes';

const HUB = new URL('../', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, HUB));
const WIDTH = 1280;
const HEIGHT = 420;
/** GitHub shows a README about 1,000 pixels wide, so this is sharp on any screen. */
const RATIO = 1.5;

const NIGHT = '#121210';
const PAPER = '#f1efe6';
const BANNERS: Record<
  string,
  { ground: string; words: string; quiet: string; heat: number; print: Omit<Palette, 'bg' | 'paper'> }
> = {
  dark: {
    ground: NIGHT,
    words: '#f4f3ec',
    quiet: '#b9b7ad',
    heat: 1,
    print: { deep: ink('#5b1b06'), ink: ink('#ea4711'), hot: ink('#ff6b2c'), chalk: ink('#f4f3ec') },
  },
  light: {
    ground: PAPER,
    words: NIGHT,
    quiet: '#5d5b54',
    heat: 0.62,
    print: { deep: ink('#8d8a7f'), ink: ink(NIGHT), hot: ink(NIGHT), chalk: ink('#ea4711') },
  },
};

const bundle = await build({
  stdin: {
    contents: `export { Surface } from './src/print/surface'; export { FRAGMENT } from './src/print/shaders'; export { unpackField } from './src/print/fieldFormat';`,
    resolveDir: fileURLToPath(HUB),
  },
  bundle: true,
  write: false,
  format: 'iife',
  globalName: 'print',
});
type Module = typeof import('../src/print/surface') &
  typeof import('../src/print/shaders') &
  typeof import('../src/print/fieldFormat');
const field = inflateRawSync(read('src/print/field.bin')).toString('base64');
const letters = read('src/pages/landing/fonts/geist.woff2').toString('base64');

const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome' });
const page = await browser.newPage({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: RATIO });
for (const [name, { ground, words, quiet, heat, print }] of Object.entries(BANNERS)) {
  await page.setContent(`<style>
    @font-face { font-family: Geist; src: url(data:font/woff2;base64,${letters}); font-weight: 100 900 }
    body { margin: 0; background: transparent; color: ${words}; font: 560 0/1 Geist; -webkit-font-smoothing: antialiased }
    main { position: relative; height: ${HEIGHT}px; overflow: hidden; border-radius: 20px; background: ${ground} }
    canvas { position: absolute; inset: 0; width: 100%; height: 100% }
    div { position: absolute; left: 64px; bottom: 60px }
    h1 { margin: 0 0 26px -7px; font-size: 148px; font-weight: inherit; letter-spacing: -.062em; line-height: .9 }
    i { font-style: normal; color: #ea4711 }
    p { margin: 0; font-size: 30px; font-weight: 480; letter-spacing: -.025em; color: ${quiet} }
  </style><main><div><h1>KRNL OS<i>.</i></h1><p>The centre of all your work.</p></div></main>`);
  await page.addScriptTag({ content: bundle.outputFiles[0].text });
  await page.evaluate(
    async ({ values, packed, width, height, ratio }) => {
      const { FRAGMENT, Surface, unpackField } = (globalThis as unknown as { print: Module }).print;
      const surface = Surface.create(document, { fragment: FRAGMENT.mark, picture: 'field' });
      if (!surface) throw new Error('This browser has no WebGL2');
      surface.prepare(unpackField(Uint8Array.from(atob(packed), (c) => c.charCodeAt(0))));
      while (surface.check() === null) await new Promise((done) => setTimeout(done, 10));
      surface.draw(width, height, ratio, values);
      const picture = new Image();
      picture.src = surface.canvas.toDataURL();
      await picture.decode();
      const canvas = Object.assign(document.createElement('canvas'), { width: width * ratio, height: height * ratio });
      canvas.getContext('2d')!.drawImage(picture, 0, 0);
      document.querySelector('main')!.prepend(canvas);
      await document.fonts.ready;
    },
    {
      values: rest(
        { bg: ink(ground), paper: ink(ground), ...print },
        { width: WIDTH, height: HEIGHT, at: [0.79, 0.52], zoom: 2.35, cell: 8, spread: 430, heat },
      ),
      packed: field,
      width: WIDTH,
      height: HEIGHT,
      ratio: RATIO,
    },
  );
  const png = await page.screenshot({ omitBackground: true });
  const webp = await page.evaluate(async (data) => {
    const picture = new Image();
    picture.src = `data:image/png;base64,${data}`;
    await picture.decode();
    const canvas = Object.assign(document.createElement('canvas'), { width: picture.width, height: picture.height });
    canvas.getContext('2d')!.drawImage(picture, 0, 0);
    return canvas.toDataURL('image/webp', 0.9).split(',')[1];
  }, png.toString('base64'));
  const file = new URL(`../docs/brand/banner-${name}.webp`, HUB);
  writeFileSync(file, Buffer.from(webp, 'base64'));
  console.log(`docs/brand/banner-${name}.webp ${Math.round((webp.length * 3) / 4 / 1000)} kB`);
}
await browser.close();

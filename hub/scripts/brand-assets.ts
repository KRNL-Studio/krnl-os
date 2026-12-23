// Draws every icon file from the one mark in src/shell/mark.ts: the favicons, the app and PWA
// icons and the brand SVGs in public/brand/. With --og URL it also captures the social image
// from the home page at that address (run `npm run build` and `npm run preview` first).
//   npx tsx scripts/brand-assets.ts [--og http://localhost:4173/home.html]
import { mkdirSync, writeFileSync } from 'node:fs';
import { chromium } from 'playwright';
import { MARK, markSvg } from '../src/shell/mark';

const PUBLIC = new URL('../public/', import.meta.url);
const out = (name: string, data: string | Buffer) => {
  writeFileSync(new URL(name, PUBLIC), data);
  console.log(`✓ public/${name}`);
};

mkdirSync(new URL('brand/', PUBLIC), { recursive: true });
out('favicon.svg', markSvg() + '\n');
out('brand/krnl-os-mark.svg', markSvg() + '\n');
out('brand/krnl-os-mark-mono.svg', markSvg({ shape: 'bare', ridge: MARK.tile, accent: MARK.tile }) + '\n');
out('brand/krnl-os-mark-mono-white.svg', markSvg({ shape: 'bare', ridge: '#fff', accent: '#fff' }) + '\n');

// PLAYWRIGHT_CHANNEL=chrome uses the installed Chrome.
const browser = await chromium.launch({ channel: process.env.PLAYWRIGHT_CHANNEL });
const page = await browser.newPage({ deviceScaleFactor: 1 });
async function png(svg: string, size: number): Promise<Buffer> {
  await page.setViewportSize({ width: size, height: size });
  await page.setContent(`<style>html,body{margin:0;background:transparent}svg{display:block}</style>${svg}`);
  return page.screenshot({ omitBackground: true });
}

// An .ico is a directory of PNGs; every browser reads the PNG form.
function ico(images: { size: number; data: Buffer }[]): Buffer {
  const head = Buffer.alloc(6 + 16 * images.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(images.length, 4);
  let offset = head.length;
  images.forEach(({ size, data }, i) => {
    const at = 6 + 16 * i;
    head.writeUInt8(size % 256, at);
    head.writeUInt8(size % 256, at + 1);
    head.writeUInt16LE(1, at + 4);
    head.writeUInt16LE(32, at + 6);
    head.writeUInt32LE(data.length, at + 8);
    head.writeUInt32LE(offset, at + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...images.map((image) => image.data)]);
}

// One page draws them, so one at a time.
const favicons = [];
for (const size of [16, 32, 48]) favicons.push({ size, data: await png(markSvg({ size }), size) });
out('favicon.ico', ico(favicons));
out('apple-touch-icon.png', await png(markSvg({ shape: 'square', size: 180 }), 180));
out('icon-192.png', await png(markSvg({ size: 192 }), 192));
out('icon-512.png', await png(markSvg({ size: 512 }), 512));
out('icon-maskable-512.png', await png(markSvg({ shape: 'square', size: 512 }), 512));

const og = process.argv.indexOf('--og');
if (og > 0) {
  // The page's own first screen, standing still, with only the name, the print and the headline.
  const shot = await browser.newPage({
    viewport: { width: 1200, height: 630 },
    deviceScaleFactor: 1,
    reducedMotion: 'reduce',
  });
  await shot.goto(process.argv[og + 1], { waitUntil: 'networkidle' });
  await shot.addStyleTag({
    content: `.landing :is(.bar nav, .enter, .tag, .ends, .under) { display: none !important }
      .landing .bar { padding: 0 48px }
      .landing .pitch { padding: 0 48px 40px }
      .landing h1 { font-size: 100px }`,
  });
  await shot.evaluate(() => document.fonts.ready);
  await shot.waitForTimeout(500);
  out('og.jpg', await shot.screenshot({ type: 'jpeg', quality: 86 }));
}
await browser.close();

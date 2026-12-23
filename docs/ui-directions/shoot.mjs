/* Screenshots of the design directions (KOB-166).
   node docs/ui-directions/shoot.mjs [a-console b-paper c-signal d-kernel]
   SCREENS=mission,issues WIDTHS=1440 THEMES=dark narrow a run.
   Writes $OUT/<direction>/<screen>-<theme>-<width>.png (OUT is krnl-ui-directions in the temporary folder by default). */
import { chromium } from '../../hub/node_modules/@playwright/test/index.mjs';
import { mkdir } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

const here = path.dirname(new URL(import.meta.url).pathname);
const out = process.env.OUT || path.join(os.tmpdir(), 'krnl-ui-directions');
const directions = process.argv.slice(2).length ? process.argv.slice(2) : ['a-console', 'b-paper', 'c-signal', 'd-kernel'];
const screens = (process.env.SCREENS || 'mission,issues,doc,chat,inbox,terminal,offline,lock,recovery,pair,web,regions').split(',');
const desktopOnly = ['web', 'regions'];
const widths = (process.env.WIDTHS || '1440,390').split(',').map(Number);
const themes = (process.env.THEMES || 'light,dark').split(',');
const heights = { 1440: 900, 1024: 768, 390: 844 };
const nav = process.env.NAV; // NAV=rail shoots D with an icon strip into <direction>-rail/

const browser = await chromium.launch();
try {
  for (const d of directions) {
    const dir = nav ? `${d}-${nav}` : d;
    await mkdir(`${out}/${dir}`, { recursive: true });
    for (const width of widths)
      for (const theme of themes) {
        const phone = width < 768;
        const context = await browser.newContext({ viewport: { width, height: heights[width] || 900 }, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone, colorScheme: theme, reducedMotion: 'reduce' });
        const page = await context.newPage();
        page.on('pageerror', (e) => console.log('PAGE ERROR', d, e.message));
        for (const screen of screens) {
          if (phone && desktopOnly.includes(screen)) continue;
          await page.goto(`file://${here}/${d}.html?screen=${screen}&theme=${theme}${nav ? `&nav=${nav}` : ''}`);
          await page.evaluate(() => document.fonts.ready);
          await page.waitForTimeout(250);
          const file = `${out}/${dir}/${screen}-${theme}-${width}.png`;
          await page.screenshot({ path: file });
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          console.log(file, overflow > 0 ? `OVERFLOW ${overflow}px` : '');
        }
        await context.close();
      }
  }
} finally {
  await browser.close();
}

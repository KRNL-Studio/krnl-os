// Dev mode at phone width (390, touch), or in dark mode with --dark: connect, pin by tapping, the
// popover, and the KRNL OS pages (approval, issue, sites).
import http from 'node:http';
import path from 'node:path';
import { siteFor } from './journey.mjs';
import { html } from './edges.mjs';

const PORT = 47311;
const APP = `http://localhost:${PORT}`;

export default async ({ page: tab, state, shot, rpc, url, settle }) => {
  const touch = await tab.evaluate(() => matchMedia("(pointer: coarse)").matches);
  const press = (loc, opts) => (touch ? loc.tap(opts) : loc.click(opts));
  const projectId = state.ids.projectId;
  const site = await siteFor(rpc, projectId, 'Test app', APP);
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html(state.url, site, req.url.split('?')[0])); });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const bar = () => tab.getByRole('toolbar', { name: 'KRNL OS dev mode' });
  const fails = [];
  const check = (ok, what) => { if (!ok) fails.push(what); };
  const vp = tab.viewportSize();
  const onScreen = async (loc, what) => {
    const b = await loc.boundingBox();
    check(b && b.x >= 0 && b.y >= 0 && b.x + b.width <= vp.width + 0.5 && b.y + b.height <= vp.height + 0.5, `${what} off screen: ${JSON.stringify(b)}`);
  };
  try {
    await tab.goto(`${APP}/invoices#krnl`);
    const connect = tab.frameLocator('iframe[title="KRNL OS dev mode"]').getByRole('button', { name: 'Connect to KRNL OS' });
    await connect.waitFor();
    await onScreen(tab.locator('krnl-devmode .card'), 'connect card');
    await shot('devmode-phone-01-card');
    const [popup] = await Promise.all([tab.waitForEvent('popup'), press(connect)]);
    const approve = popup.getByRole('button', { name: 'Connect', exact: true });
    await approve.waitFor();
    await popup.screenshot({ path: path.join(process.cwd(), '.verify/evidence/devmode-phone-popup.png') });
    await approve.click();
    await bar().getByRole('button', { name: 'Pin an element' }).and(tab.locator(':not([disabled])')).waitFor({ timeout: 15_000 }).catch(() => {});
    await tab.waitForTimeout(800);
    await onScreen(bar(), 'toolbar');
    check(await bar().getByText('LAU · Verify Owner').isVisible(), 'the toolbar hides the project and name');
    await shot('devmode-phone-03-connected');

    if (touch) {
      // Without the pencil, the app hears taps (so the check below means something).
      const before = await tab.evaluate(() => window.appTouches);
      await press(tab.locator('main h1'));
      check((await tab.evaluate(() => window.appTouches)) > before, 'the app never hears taps, even without the pencil');
    }
    // Tap the pencil, tap a row, write, add.
    await press(bar().getByRole('button', { name: 'Pin an element' }));
    if (touch) {
      // With the pencil out, a finger still scrolls the page.
      const cdp = await tab.context().newCDPSession(tab);
      // Raw touches: headless Chrome ignores a synthesized scroll gesture.
      const at = (y) => [{ x: 200, y }];
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: at(600) });
      for (let y = 590; y >= 300; y -= 10) await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: at(y) });
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await tab.waitForTimeout(400);
      check((await tab.evaluate(() => scrollY)) > 100, 'a swipe with the pencil out did not scroll');
      await tab.evaluate(() => scrollTo(0, 0));
      await tab.waitForTimeout(200);
    }
    const heard = await tab.evaluate(() => window.appTouches);
    await press(tab.getByTestId('row-3'), { position: { x: 40, y: 12 } });
    check((await tab.evaluate(() => window.appTouches)) === heard, 'the app heard a touch made with the pencil');
    const note = tab.getByRole('textbox', { name: 'What is wrong here?' });
    await note.waitFor();
    check(new URL(tab.url()).pathname === '/invoices', 'a tap with the pencil followed a link');
    await onScreen(tab.locator('krnl-devmode .box'), 'comment box');
    await shot('devmode-phone-04-box');
    await note.fill('Row 1003 is cut off on phones');
    await press(tab.locator('krnl-devmode .box').getByRole('button', { name: 'Add issue' }));
    const filed = tab.getByRole('status').filter({ hasText: /added/ });
    await filed.waitFor({ timeout: 30_000 });
    const key = (await filed.textContent()).match(/LAU-\d+/)[0];
    const mark = tab.locator(`krnl-devmode .mark[title^="${key}:"]`);
    await mark.waitFor();
    await shot('devmode-phone-05-filed');
    const offs = await tab.locator('krnl-devmode .mark').evaluateAll((ms) => ms.filter((m) => !m.hidden).map((m) => m.getBoundingClientRect()).filter((r) => r.right > innerWidth || r.left < 0).length);
    check(offs === 0, `${offs} marks off the side of the screen`);
    // Filing a pin ended pin mode, so the next tap is the app's (KOB-2).
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'false', 'pin mode stayed on after the pin');
    await press(mark);
    const pop = tab.locator('krnl-devmode .pop');
    await pop.waitFor();
    await onScreen(pop, 'popover');
    await shot('devmode-phone-06-popover');
    const issueId = (await pop.getByRole('link', { name: 'Open in KRNL OS' }).getAttribute('href')).split('/').pop();
    const filedPin = (await rpc('query', 'devmode:issuePins', { issueId })).pins[0];
    check(filedPin.page.theme === 'light', `a light page was recorded as ${filedPin.page.theme}`);
    await press(pop.getByRole('button', { name: 'Close' }));
    await press(bar().getByRole('button', { name: 'More' }));
    await onScreen(tab.locator('krnl-devmode .menu'), 'menu');
    check(!(await tab.getByRole('status').filter({ hasText: /added/ }).isVisible()), 'the toast still covers the open menu');
    await shot('devmode-phone-07-menu');

    await tab.goto(url(`/w/${state.ids.workspaceId}/p/${projectId}/issues/${issueId}`));
    await settle();
    const region = tab.getByRole('region', { name: 'Pinned in dev mode' });
    await region.waitFor({ timeout: 15_000 });
    await region.scrollIntoViewIfNeeded();
    await shot('devmode-phone-08-issue');
    const overflow = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow <= 0, `issue page scrolls sideways by ${overflow}px`);
    const pageShot = region.getByRole('img', { name: 'Screenshot of the page' });
    await pageShot.evaluate((img) => img.decode());
    if (touch) {
      const h = (await pageShot.boundingBox()).height;
      check(h >= 370, `a phone page shot is only ${h}px tall at phone width`);
      // The same issue on a computer: the tall page shot stands beside the element, as tall as it.
      await tab.setViewportSize({ width: 1365, height: 900 });
      await tab.waitForTimeout(300);
      await region.scrollIntoViewIfNeeded();
      const el = await region.getByRole('img', { name: 'Screenshot of the pinned element' }).boundingBox();
      const pg = await pageShot.boundingBox();
      check(pg.height >= 300 && Math.abs(pg.y - el.y) < 40 && pg.x > el.x, `phone shots on a computer: element ${JSON.stringify(el)}, page ${JSON.stringify(pg)}`);
      await shot('devmode-phone-08b-issue-on-computer');
      await tab.setViewportSize({ width: 390, height: 844 });
    }

    await tab.goto(url(`/w/${state.ids.workspaceId}/p/${projectId}/devmode`));
    await settle();
    await shot('devmode-phone-09-sites');
    const overflow2 = await tab.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    check(overflow2 <= 0, `sites page scrolls sideways by ${overflow2}px`);
    const cards = await tab.getByRole('region', { name: 'Test app' }).count();
    await tab.getByRole('region', { name: 'Test app' }).getByRole('button', { name: 'Edit' }).click();
    await tab.getByRole('heading', { name: 'Edit Test app' }).waitFor();
    check((await tab.getByRole('region', { name: 'Test app' }).count()) === cards - 1, 'the edited site still shows its card next to the form');
    await shot('devmode-phone-10-site-form');
    if (fails.length) throw new Error(fails.join(' | '));
  } finally {
    server.close();
  }
};

// Every control and edge a person would hit, at desktop width.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const OUT = path.join(process.cwd(), '.verify/evidence/devmode');
import { siteFor } from './journey.mjs';

const PORT = 47311;
const APP = `http://localhost:${PORT}`;

export function html(base, site, path) {
  const rows = Array.from({ length: 40 }, (_, i) => `<li data-testid="row-${i}">Invoice ${1000 + i} <a href="/invoices/${i}">View</a></li>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${path === '/invoices' ? 'Invoices' : 'Other page'} · Test app</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; background: #fff; color: #222; }
  header { position: fixed; top: 0; left: 0; right: 0; height: 52px; background: #222; color: #fff; display: flex; align-items: center; gap: 16px; padding: 0 24px; z-index: 10; }
  main { padding: 72px 24px 24px; max-width: 720px; margin: 0 auto; }
  li { padding: 10px 0; border-bottom: 1px solid #eee; }
  .hero { width: 100%; height: 360px; background: linear-gradient(135deg, #2b59c3, #7a3ccf); border-radius: 12px; color: #fff; display: flex; align-items: end; padding: 16px; box-sizing: border-box; }
</style>
<script src="${base}/devmode.js" data-site="${site}" async></script></head><body>
<header><b>Test app</b><button id="go" type="button">Other page</button><input id="search" placeholder="Search" aria-label="Search"></header>
<main><div class="hero" data-testid="hero">Big banner</div><h1>Invoices</h1><ul>${rows}</ul></main>
<script>
  // What the app itself hears: dev mode keeps touches from it while pinning.
  window.appTouches = 0;
  // A single-key shortcut of the app's own, written as KRNL OS writes C: not while typing, not if already handled.
  window.appC = 0;
  document.addEventListener('keydown', (e) => {
    if (e.key === 'c' && !e.defaultPrevented && !e.metaKey && !e.ctrlKey && !e.altKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName)) window.appC++;
  });
  for (const t of ['touchstart', 'touchend']) document.addEventListener(t, () => window.appTouches++, true);
  document.getElementById('go').onclick = () => { history.pushState({}, '', '/other'); document.title = 'Other page · Test app'; document.querySelector('h1').textContent = 'Other'; };
</script></body></html>`;
}

export default async ({ page: tab, state, shot, rpc, url }) => {
  const projectId = state.ids.projectId;
  const site = await siteFor(rpc, projectId, 'Test app', APP);
  const server = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(html(state.url, site, req.url.split('?')[0])); });
  await new Promise((r) => server.listen(PORT, '127.0.0.1', r));
  const bar = () => tab.getByRole('toolbar', { name: 'KRNL OS dev mode' });
  const fails = [];
  const check = (ok, what) => { if (!ok) fails.push(what); };
  try {
    // Connect (a fresh browser has no token).
    await tab.goto(`${APP}/invoices#krnl`);
    const connect = tab.frameLocator('iframe[title="KRNL OS dev mode"]').getByRole('button', { name: 'Connect to KRNL OS' });
    await connect.waitFor();
    const cardBox = await tab.locator('krnl-devmode .card').boundingBox();
    check(cardBox && cardBox.height < 220, `connect card is ${cardBox?.height}px tall`);
    await shot('devmode-edge-01-card');
    check(!(await bar().getByRole('button', { name: 'More' }).isVisible()), 'More shows while not connected');
    const [popup] = await Promise.all([tab.waitForEvent('popup'), connect.click()]);
    await popup.getByRole('button', { name: 'Connect', exact: true }).click();
    await bar().getByText('LAU · Verify Owner').waitFor();

    // Typing C in the app's own field must not start the pencil.
    await tab.locator('#search').fill('');
    await tab.locator('#search').type('acme');
    check((await tab.locator('#search').inputValue()) === 'acme', 'typing in the app field was swallowed');
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'false', 'C in a field started the pencil');

    // A bare C is the app's: dev mode leaves it alone, and the app hears it (KOB-19).
    await tab.locator('main h1').click();
    await tab.keyboard.press('c');
    check((await tab.evaluate(() => window.appC)) === 1, 'a bare C did not reach the app');
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'false', 'a bare C started the pencil');

    // Alt+Shift+P starts pin mode, and the bar says so; Escape ends it.
    await tab.keyboard.press('Alt+Shift+P');
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'true', 'Alt+Shift+P did not start the pencil');
    check(await bar().getByText(/^Pin mode on/).isVisible(), 'the bar does not say pin mode is on');
    await shot('devmode-edge-01b-pin-mode');
    await tab.keyboard.press('Escape');
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'false', 'Escape did not stop the pencil');
    check(!(await bar().getByText(/^Pin mode on/).isVisible()), 'the bar still says pin mode is on after Escape');
    // Alt+Shift+P again, and the same chord ends it.
    await tab.keyboard.press('Alt+Shift+P');
    await tab.keyboard.press('Alt+Shift+P');
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'false', 'Alt+Shift+P twice left pin mode on');

    // The pencil on a link does not follow it.
    await tab.keyboard.press('Alt+Shift+P');
    await tab.getByTestId('row-2').getByRole('link').click();
    check(new URL(tab.url()).pathname === '/invoices', `pencil click followed the link to ${tab.url()}`);
    const note = tab.getByRole('textbox', { name: 'What is wrong here?' });
    await note.waitFor();
    await shot('devmode-edge-02-link-box');
    const what = tab.locator('krnl-devmode .box .what');
    // An empty note: clicking elsewhere picks that instead. With words in it, they are kept.
    await tab.getByTestId('row-5').click({ position: { x: 40, y: 12 } });
    check((await what.textContent()).includes('Invoice 1005'), `re-pick with an empty note: ${await what.textContent()}`);
    await note.fill('half a thought');
    await tab.getByTestId('row-6').click({ position: { x: 40, y: 12 } });
    check((await what.textContent()).includes('Invoice 1005') && (await note.inputValue()) === 'half a thought', 'a click with words in the note moved or lost them');
    await note.fill('');
    await note.press('Enter');
    check(await note.isVisible(), 'empty note closed the box');
    await note.press('Escape');
    check(!(await note.isVisible()), 'Escape did not close the box');
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'false', 'Escape in the box left pin mode on');
    // Cancel is Escape: it ends pin mode too.
    await tab.keyboard.press('Alt+Shift+P');
    await tab.getByTestId('row-4').click({ position: { x: 40, y: 12 } });
    await note.waitFor();
    await tab.locator('krnl-devmode .box').getByRole('button', { name: 'Cancel' }).click();
    check(!(await note.isVisible()), 'Cancel did not close the box');
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'false', 'Cancel left pin mode on');
    // Armed again for the next pin.
    await tab.keyboard.press('Alt+Shift+P');

    // Scroll down, pin a row under the fixed header, and check the mark follows on scroll.
    await tab.mouse.wheel(0, 900);
    await tab.waitForTimeout(400);
    await tab.getByTestId('row-20').click({ position: { x: 40, y: 12 } });
    await note.fill('Invoice 1020 shows the wrong total');
    await note.press('Enter');
    const filed = tab.getByRole('status').filter({ hasText: /added/ });
    await filed.waitFor({ timeout: 30_000 });
    // Pin mode ended with the pin (KOB-2): a click now is the app's, and the bar is back to normal.
    check((await bar().getByRole('button', { name: 'Pin an element' }).getAttribute('aria-pressed')) === 'false', 'pin mode stayed on after the pin was filed');
    check(!(await bar().getByText(/^Pin mode on/).isVisible()), 'the bar still says pin mode is on after a pin');
    const route = tab.url();
    await tab.locator('#go').click();
    check((await tab.locator('h1').textContent()) === 'Other', 'the click after a pin was not the app\'s');
    check(!(await note.isVisible()), 'the click after a pin started another pin');
    await tab.goBack();
    await tab.waitForTimeout(1200);
    check(tab.url() === route, `back to ${tab.url()}`);
    const key = (await filed.textContent()).match(/LAU-\d+/)[0];
    const mine = tab.locator(`krnl-devmode .mark[title^="${key}:"]`);
    await mine.waitFor();
    await shot('devmode-edge-03-scrolled-filed');
    // Earlier runs pinned the same row: every mark there must still be clickable.
    const spots = await tab.locator('krnl-devmode .mark').evaluateAll((ms) => ms.filter((m) => !m.hidden).map((m) => m.getBoundingClientRect()).map((r) => `${Math.round(r.x)},${Math.round(r.y)}`));
    check(new Set(spots).size === spots.length, `marks stacked on one spot: ${spots}`);
    const markAt = async () => (await mine.boundingBox())?.y;
    const rowAt = async () => (await tab.getByTestId('row-20').boundingBox())?.y;
    const before = [await markAt(), await rowAt()];
    await tab.mouse.wheel(0, -300);
    await tab.waitForTimeout(500);
    const after = [await markAt(), await rowAt()];
    check(Math.abs((before[0] - before[1]) - (after[0] - after[1])) < 3, `mark drifted from its row on scroll: ${before} -> ${after}`);
    await tab.keyboard.press('Escape');

    // The popover on a mark.
    await mine.click();
    const pop = tab.locator('krnl-devmode .pop');
    await pop.waitFor();
    const popText = await pop.textContent();
    check(/LAU-\d+ · Open/.test(popText) && popText.includes('Invoice 1020 shows the wrong total'), `popover reads: ${popText}`);
    const href = await pop.getByRole('link', { name: 'Open in KRNL OS' }).getAttribute('href');
    check(href.startsWith(`${state.url}/w/${state.ids.workspaceId}/p/${projectId}/issues/`), `popover link ${href}`);
    await shot('devmode-edge-04-popover');
    const pb = await pop.boundingBox();
    const vp = tab.viewportSize();
    check(pb.x >= 0 && pb.y >= 0 && pb.x + pb.width <= vp.width && pb.y + pb.height <= vp.height, `popover off screen: ${JSON.stringify(pb)}`);
    await tab.keyboard.press('Escape');
    check(!(await pop.isVisible()), 'Escape did not close the popover');
    await mine.click();
    await pop.getByRole('button', { name: 'Close' }).click();
    check(!(await pop.isVisible()), 'the popover close button did not close it');

    // Hide and show pins.
    const count = bar().getByRole('button', { name: /pins? on this page/ });
    await count.click();
    check(!(await mine.isVisible()), 'hiding pins left marks visible');
    await count.click();

    // A route change in the app refreshes the pins for the new page.
    await tab.locator('#go').click();
    await tab.waitForTimeout(1600);
    check((await count.getAttribute('aria-label')) === '0 pins on this page', `after a route change: ${await count.getAttribute('aria-label')}`);
    await tab.goBack();
    await tab.waitForTimeout(1600);

    // Work starts on it in KRNL OS: the mark turns amber after the next refresh.
    const issueId = href.split('/').pop();
    await rpc('mutation', 'issues:update', { issueId, status: 'in_progress' });
    await tab.reload();
    await tab.locator(`krnl-devmode .mark.working[title^="${key}:"]`).waitFor({ timeout: 15_000 });
    await shot('devmode-edge-05-working');

    // Close: gone, forgotten for the tab; Alt+Shift+K brings it back.
    await bar().getByRole('button', { name: 'Close dev mode (Alt+Shift+K)' }).click();
    check(!(await bar().isVisible()), 'close left the toolbar');
    await tab.goto(`${APP}/invoices`);
    await tab.waitForTimeout(800);
    check(!(await tab.locator('krnl-devmode').count()), 'closed dev mode came back on reload');
    await tab.keyboard.press('Alt+Shift+K');
    await bar().getByText('LAU · Verify Owner').waitFor({ timeout: 15_000 });

    // Disconnect: back to the card, and the token is dead.
    await bar().getByRole('button', { name: 'More' }).click();
    await shot('devmode-edge-06-menu');
    await tab.keyboard.press('Escape');
    check(!(await tab.getByRole('menuitem', { name: 'Disconnect this browser' }).isVisible()), 'Escape did not close the menu');
    await bar().getByRole('button', { name: 'More' }).click();
    await tab.getByRole('menuitem', { name: 'Disconnect this browser' }).click();
    await tab.frameLocator('iframe[title="KRNL OS dev mode"]').getByRole('button', { name: 'Connect to KRNL OS' }).waitFor();
    await tab.reload();
    await tab.frameLocator('iframe[title="KRNL OS dev mode"]').getByRole('button', { name: 'Connect to KRNL OS' }).waitFor({ timeout: 15_000 });
    await shot('devmode-edge-07-disconnected');
    check(!(await bar().getByRole('button', { name: 'More' }).isVisible()), 'More shows after disconnecting');

    // The issue as filed from a scrolled page with a fixed header.
    const pins = await rpc('query', 'devmode:issuePins', { issueId });
    check(pins.pins[0].label === 'listitem "Invoice 1020 View"', `label ${pins.pins[0].label}`);
    check(pins.pins[0].target.css[0] === '[data-testid="row-20"]', `selector ${pins.pins[0].target.css[0]}`);
    fs.mkdirSync(OUT, { recursive: true });
    for (const s of pins.shots) {
      const res = await fetch(s.url);
      fs.writeFileSync(`${OUT}/shot-${s.role}.webp`, Buffer.from(await res.arrayBuffer()));
    }
    await tab.goto(url(`/w/${state.ids.workspaceId}/p/${projectId}/issues/${issueId}`));
    await tab.getByRole('region', { name: 'Pinned in dev mode' }).waitFor({ timeout: 15_000 });
    await tab.getByRole('region', { name: 'Pinned in dev mode' }).scrollIntoViewIfNeeded();
    await shot('devmode-edge-08-issue');
    if (fails.length) throw new Error(fails.join(' | '));
  } finally {
    server.close();
  }
};

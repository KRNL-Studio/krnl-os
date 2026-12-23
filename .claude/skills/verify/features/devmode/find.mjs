// Finding dev mode: the project's More menu, the sites list with its "Open with dev mode"
// link and the shortcut for the viewer's keyboard, the read-only view for people who cannot manage
// sites, and the Pins filter on the issues list. Run with and without --phone.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { siteFor } from './journey.mjs';
import { html } from './edges.mjs';

const PORT = 47311;
const APP = `http://localhost:${PORT}`;
const OUT = process.env.DEVMODE_OUT ?? path.join(process.cwd(), '.verify/evidence/devmode');

export default async ({ page: tab, state, url, settle, shot, rpc }) => {
  fs.mkdirSync(OUT, { recursive: true });
  const { workspaceId, projectId } = state.ids;
  const project = `/w/${workspaceId}/p/${projectId}`;
  const touch = await tab.evaluate(() => matchMedia('(pointer: coarse)').matches);
  const site = await siteFor(rpc, projectId, 'Test app', APP);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html(state.url, site, req.url.split('?')[0]));
  });
  await new Promise((resolve) => server.listen(PORT, '127.0.0.1', resolve));
  const fails = [];
  const check = (ok, what) => {
    if (!ok) fails.push(what);
  };
  try {
    // 1. The sidebar has no pages of a project, so dev mode, once a site is set up, is in the
    //    More menu on the project's cover, and it opens the page.
    await tab.goto(url(project));
    await settle();
    check(!(await tab.getByRole('link', { name: 'Dev mode', exact: true }).count()), 'the sidebar still links Dev mode');
    const more = tab.getByRole('navigation', { name: 'Launch pages' }).getByRole('button', { name: 'More', exact: true });
    await (touch ? more.tap() : more.click());
    const dev = tab.getByRole('menuitem', { name: 'Dev mode', exact: true });
    await dev.waitFor({ timeout: 10_000 });
    await shot('devmode-find-1-nav');
    await (touch ? dev.tap() : dev.click());
    await tab.waitForURL(new RegExp(`${project}/devmode$`));
    await settle();
    const card = tab.getByRole('region', { name: 'Test app' });
    await card.waitFor({ timeout: 15_000 });

    // 2. The site lists its Open link (address plus #krnl, new tab, noopener) and the shortcut.
    const open = card.getByRole('link', { name: 'Open with dev mode' });
    check((await open.getAttribute('href')) === `${APP}/#krnl`, `Open link href ${await open.getAttribute('href')}`);
    check((await open.getAttribute('target')) === '_blank', 'Open link does not open a new tab');
    check(/\bnoopener\b/.test((await open.getAttribute('rel')) ?? ''), `Open link rel ${await open.getAttribute('rel')}`);
    const keys = async (c) => (await c.locator('[data-slot="kbd-group"]').first().textContent())?.replace(/\s/g, '');
    // The caps follow the browser's own platform: Alt Shift K on a PC or Linux, ⌥ ⇧ K on a Mac.
    const onMac = await tab.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
    const want = onMac ? '⌥⇧K' : 'AltShiftK';
    check((await keys(card)) === want, `the shortcut shows ${await keys(card)}, not ${want}`);
    check(await tab.getByRole('button', { name: 'Add a site' }).isVisible(), 'an admin is not offered Add a site');
    await tab.screenshot({ path: path.join(OUT, `devmode-find-2-sites${touch ? '-phone' : ''}.png`) });

    // 3. Following the link opens the app in a new tab with dev mode already open.
    const [app] = await Promise.all([tab.context().waitForEvent('page'), touch ? open.tap() : open.click()]);
    await app.waitForLoadState();
    check(new URL(app.url()).origin === APP && new URL(app.url()).hash === '#krnl', `opened ${app.url()}`);
    await app.getByRole('toolbar', { name: 'KRNL OS dev mode' }).waitFor({ timeout: 20_000 });
    await app.screenshot({ path: path.join(OUT, `devmode-find-3-opened${touch ? '-phone' : ''}.png`) });
    await app.close();

    // 4. A Mac viewer is shown ⌥ ⇧ K.
    const mac = await tab.context().newPage();
    await mac.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'MacIntel' }));
    await mac.goto(url(`${project}/devmode`));
    const macCard = mac.getByRole('region', { name: 'Test app' });
    await macCard.waitFor({ timeout: 15_000 });
    check((await keys(macCard)) === '⌥⇧K', `a Mac viewer is not shown ⌥ ⇧ K: ${await keys(macCard)}`);
    await mac.screenshot({ path: path.join(OUT, `devmode-find-4-mac${touch ? '-phone' : ''}.png`) });
    await mac.close();

    // 5. Someone who cannot manage sites (the server says so; the sites list is stubbed, since this
    // instance has one user) sees the list and the link but no editing.
    const viewer = await tab.context().newPage();
    await viewer.route('**/api/rpc', async (route) => {
      const body = JSON.parse(route.request().postData() ?? '{}');
      const res = await route.fetch();
      const json = await res.json();
      (body.calls ?? []).forEach((c, i) => {
        if (c.path === 'devmode:sites' && json.results?.[i]?.value) json.results[i].value.canManage = false;
      });
      await route.fulfill({ response: res, json });
    });
    await viewer.goto(url(`${project}/devmode`));
    const viewCard = viewer.getByRole('region', { name: 'Test app' });
    await viewCard.waitFor({ timeout: 15_000 });
    check(await viewCard.getByRole('link', { name: 'Open with dev mode' }).isVisible(), 'a viewer does not see the Open link');
    for (const name of ['Add a site', 'Edit', 'Remove Test app'])
      check(!(await viewer.getByRole('button', { name }).count()), `a viewer is offered "${name}"`);
    await viewer.screenshot({ path: path.join(OUT, `devmode-find-5-viewer${touch ? '-phone' : ''}.png`) });
    await viewer.close();

    // 6. The Pins filter: only issues labelled pin; a title that merely contains "pin" is not one.
    const pinned = await rpc('mutation', 'issues:create', { projectId, title: 'Save does nothing', labels: ['pin'] });
    await rpc('mutation', 'issues:create', { projectId, title: 'Spinning wheel never stops' });
    await tab.goto(url(`${project}/issues`));
    await settle();
    const rows = tab.getByRole('main');
    await rows.getByText('Spinning wheel never stops').first().waitFor({ timeout: 15_000 });
    await rows.getByText('Write the launch checklist').first().waitFor();
    // Pinned is a field of the Filter menu (spec 3.5): Filter, then Pinned, then its one value. It shows as a
    // chip, and Clear in the chip row turns it off.
    const press = (el) => (touch ? el.tap() : el.click());
    check(await tab.getByRole('button', { name: 'Filter', exact: true }).isVisible(), 'a filter is set before any is chosen');
    await shot('devmode-find-6-issues');
    await press(tab.getByRole('button', { name: 'Filter', exact: true }));
    await press(tab.getByRole('option', { name: 'Pinned', exact: true }));
    await press(tab.getByRole('option', { name: 'Pinned in dev mode', exact: true }));
    await tab.keyboard.press('Escape');
    // The filter lives in the address, which the router shows a moment after the tap.
    const pressed = await tab
      .getByRole('button', { name: 'Filter, 1 set', exact: true })
      .waitFor({ timeout: 5_000 })
      .then(() => true, () => false);
    check(pressed, 'Pinned did not set a filter');
    const withPins = async () => press(tab.getByRole('button', { name: 'Clear', exact: true }).first());
    await rows.getByText('Save does nothing').first().waitFor();
    check(!(await rows.getByText('Spinning wheel never stops').count()), 'Pins left an issue without the pin label');
    check(!(await rows.getByText('Write the launch checklist').count()), 'Pins left the seeded issue');
    await shot('devmode-find-7-pins-only');
    await withPins();
    await rows.getByText('Write the launch checklist').first().waitFor();
    check(await rows.getByText('Spinning wheel never stops').first().isVisible(), 'turning Pins off did not bring the issues back');
    // API read-back: the label is what the filter used.
    const listed = await rpc('query', 'issues:list', { projectId });
    const labelled = listed.rows.filter((r) => r.issue.labels.includes('pin')).map((r) => r.issue.title);
    check(labelled.includes('Save does nothing') && !labelled.includes('Spinning wheel never stops'), `labels: ${labelled}`);
    void pinned;
    if (fails.length) throw new Error(fails.join(' | '));
  } finally {
    server.close();
  }
};

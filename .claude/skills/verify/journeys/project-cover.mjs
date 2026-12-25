// A project's cover: the poster on its first page, the band over the others, its tabs, its More menu and Share.
import assert from 'node:assert/strict';

export default async function projectCover({ page, url, state, rpc, settle, shot }) {
  const phone = page.viewportSize().width < 768;
  const { projectId } = state.ids;
  const root = url(state.routes.project);
  const tabs = page.getByRole('navigation', { name: 'Launch pages' });
  const tab = (name) => tabs.getByRole('link', { name, exact: true });
  const more = tabs.getByRole('button', { name: 'More', exact: true });
  const height = () => page.locator('.cover').evaluate((el) => el.offsetHeight);
  const on = async (name) => {
    await tabs.locator('[aria-current=page]').filter({ hasText: new RegExp(`^${name}$`) }).waitFor();
    assert.equal(await tabs.locator('[aria-current=page]').count(), 1);
  };
  const at = (path) => page.waitForURL((to) => to.href.replace(/\/$/, '') === root + path);

  const week = page.getByRole('region', { name: 'This week' }).locator('p');
  const finished = async () => Number.parseInt(await week.innerText(), 10);

  // The first page.
  const issue = await rpc('mutation', 'issues:create', { projectId, title: 'Print the summer guide' });
  await rpc('mutation', 'issues:update', { issueId: issue.id, status: 'in_progress' });
  await page.goto(root);
  await settle();
  assert.equal(await page.getByRole('heading', { level: 1 }).count(), 1);
  assert.equal(await page.getByRole('heading', { level: 1, name: /^Launch/ }).count(), 1);
  const work = page.getByRole('region', { name: 'Open work' });
  await work.getByRole('link', { name: /Print the summer guide/ }).waitFor();
  await page.getByRole('region', { name: 'Right now' }).getByText('It’s quiet in here.').waitFor();
  await week.filter({ hasText: /^\d+ finished, \d+ open$/ }).waitFor();
  const before = await finished();
  assert.equal(await page.getByRole('region', { name: 'Decided' }).count(), 0, 'nothing was decided, so there is no such part');
  await shot('cover-tall');
  const tall = await height();

  // It is live: finishing the issue takes it off the list and counts it.
  await rpc('mutation', 'issues:update', { issueId: issue.id, status: 'done' });
  await work.getByRole('link', { name: /Print the summer guide/ }).waitFor({ state: 'detached' });
  assert.equal(await finished(), before + 1);

  // The panel rises over the poster as it scrolls, though all of this page fits in it, and the poster makes way: a band is left over the
  // page. It is the browser's own scrolling, over the poster as over the page.
  const look = () =>
    page.evaluate(() => {
      const box = (s) => document.querySelector(s).getBoundingClientRect();
      const [main, sheet, cover] = ['main', '.cover-sheet', '.cover'].map(box);
      const part = (s) => document.querySelector(`.cover [data-fold="${s}"]`)?.getBoundingClientRect();
      return { top: sheet.top, foot: sheet.bottom, band: main.top, end: main.bottom, cover: cover.height, name: part('name'), tabs: part('tabs'), raised: document.querySelector('.cover').hasAttribute('data-raised') };
    });
  const still = () => page.waitForFunction(() => !document.getAnimations().some((a) => a.effect?.target?.closest?.('.shell-room')));
  const open = await look();
  assert.ok(Math.abs(open.top - tall) < 1.5 && !open.raised, 'the sheet begins where the poster ends');
  assert.ok(open.foot >= open.end, 'the sheet fills the panel');
  /** Turn the wheel, and wait until the sheet has come to where that brings it. */
  const scroll = async (by) => {
    const from = await page.evaluate(() => document.querySelector('main').scrollTop);
    await page.mouse.wheel(0, by);
    await page.waitForFunction((to) => {
      const main = document.querySelector('main');
      const there = Math.max(0, Math.min(to, main.scrollHeight - main.clientHeight));
      return Math.abs(main.scrollTop - there) < 1 && document.querySelector('.cover').hasAttribute('data-raised') === there > 0;
    }, from + by);
    await still();
  };
  const over = phone ? { x: 60, y: open.top - 130 } : { x: 200, y: open.top / 2 };
  await page.mouse.move(over.x, over.y);
  await scroll(60);
  const part = await look();
  assert.ok(part.top < open.top - 40 && part.top > part.band, 'it rises with the wheel');
  assert.ok(part.name.bottom <= part.band + 1 && part.tabs.bottom <= part.band + 1, 'the name and the tabs stand in the band');
  await shot('cover-rising');
  await scroll(2000);
  const risen = await look();
  assert.ok(Math.abs(risen.top - risen.band) < 1 && risen.foot >= risen.end - 1, 'the sheet has the whole panel');
  assert.ok(risen.band <= (phone ? 91 : 97), 'and a band is left over it');
  await shot('cover-risen');
  // A page longer than the panel has the sheet under all of it.
  const patch = async () => {
    const { x, y, height } = await page.locator('main').boundingBox();
    return page.screenshot({ clip: { x: x + 3, y: y + height - 60, width: 8, height: 40 } });
  };
  const ground = await patch();
  const long = (min) => page.locator('main > .now').evaluate((now, min) => (now.style.minHeight = min), min);
  await long('9000px');
  await scroll(20000);
  assert.ok((await patch()).equals(ground), 'the sheet goes on to the end of the page');
  await long('');
  await scroll(-30000);
  const back = await look();
  assert.deepEqual([back.top, back.cover, back.raised], [open.top, open.cover, false], 'the poster opens again');
  // Every layer as large as the window costs 20 MB and more on a sharp screen. The window has one, the app has one, and the page has one.
  if (!phone) {
    const browser = await page.context().newCDPSession(page);
    const layers = new Promise((resolve) => browser.on('LayerTree.layerTreeDidChange', (e) => e.layers && resolve(e.layers)));
    await browser.send('LayerTree.enable');
    const { width, height: tallness } = page.viewportSize();
    const large = (await layers).filter((l) => l.drawsContent && l.width * l.height > 0.6 * width * tallness);
    assert.ok(large.length <= 3, `${large.length} layers as large as the window: ${large.map((l) => `${l.width}x${l.height}`)}`);
    await browser.detach();
  }
  // Over a tab the wheel turns the page as well. The next page starts at its top, under a band that is there already.
  const chosen = await tab('Issues').boundingBox();
  await page.mouse.move(chosen.x + 8, chosen.y + 8);
  await scroll(2000);
  assert.ok(Math.abs((await look()).top - risen.band) < 1);

  // A tab folds the poster to a band, and the name opens it again. The page never lets go of what is under it.
  await tab('Issues').click();
  await at('/issues');
  await settle();
  await on('Issues');
  assert.ok((await height()) < tall / 2, 'the poster folded to a band');
  await page.waitForFunction(() => !document.getAnimations().some((a) => a.effect?.target?.closest?.('.shell-room')));
  const under = await page.evaluate(() => {
    const [cover, main] = ['.cover', 'main'].map((s) => document.querySelector(s).getBoundingClientRect());
    const stage = document.querySelector('.shell-stage');
    return { gap: main.top - cover.bottom, scrolled: document.querySelector('main').scrollTop, left: stage.style.cssText + document.querySelector('main').style.cssText };
  });
  assert.deepEqual(under, { gap: 0, scrolled: 0, left: '' });
  await shot('cover-band');
  await page.getByRole('link', { name: /^Launch\W?$/ }).filter({ visible: true }).last().click();
  await at('');
  await on('Now');
  assert.ok(Math.abs((await height()) - tall) < 2);
  await still();
  assert.deepEqual((({ top, raised }) => ({ top, raised }))(await look()), { top: open.top, raised: false }, 'it opens at its top');

  // The number keys, and what has no room in the row.
  if (!phone) {
    await page.locator('body').press('4');
    await at('/docs');
    await on('Docs');
    await page.locator('body').press('1');
    await at('');
  }
  await more.click();
  const item = (name) => page.getByRole('menuitem', { name, exact: true });
  await item('Settings').waitFor();
  await shot('cover-more');
  await item('Settings').click();
  await at('/settings');
  await on('Settings');

  // Share is the way to invite people, from the cover or, on a phone, from its menu.
  await page.goto(root);
  await settle();
  if (phone) {
    await more.click();
    await item('Share').click();
  } else await page.locator('.cover').getByRole('button', { name: /^Share/ }).click();
  await page.getByRole('dialog', { name: 'Share Launch' }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'hidden' });

  // What the project is for is said on the cover, and changed there.
  await rpc('mutation', 'projects:update', { projectId, description: 'A guide to the summer shows.' });
  const line = page.getByRole('button', { name: 'Edit description: A guide to the summer shows.' });
  await line.waitFor();
  await line.click();
  const field = page.getByRole('textbox', { name: 'Description' });
  await field.fill('A printed guide to the summer shows.');
  await field.press('ControlOrMeta+Enter');
  await page.getByRole('button', { name: 'Edit description: A printed guide to the summer shows.' }).waitFor();
  await shot('cover-described');
}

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
    return { gap: main.top - cover.bottom, left: stage.style.cssText + document.querySelector('main').style.cssText };
  });
  assert.deepEqual(under, { gap: 0, left: '' });
  await shot('cover-band');
  await page.getByRole('link', { name: /^Launch\W?$/ }).filter({ visible: true }).last().click();
  await at('');
  await on('Now');
  assert.ok(Math.abs((await height()) - tall) < 2);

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

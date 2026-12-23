import assert from 'node:assert/strict';
import { inboxOf } from './inbox-one.mjs';
import { issuesOf } from './issues-list.mjs';
import { seedToday } from './today.mjs';

// What a row can do, reached by a finger and by the keyboard: a swipe, a long press and Shift F10 open the same menu.
export default async (ctx) => {
  const { page, url, state } = ctx;
  // Something for the Inbox to list.
  await seedToday(ctx);
  const phone = page.viewportSize().width < 768;
  const index = page.locator('.shell-index');
  const rows = index.locator('[data-slot=list-row]');
  const button = (name) => page.getByRole('button', { name, exact: true });
  const menu = page.getByRole('dialog', { name: 'Actions' });
  const byFinger = async (row, press) => {
    for (const method of ['keys', 'swipe']) {
      if (method === 'keys') {
        await press.focus();
        await page.keyboard.press('Shift+F10');
      } else {
        await row.dispatchEvent('touchstart', { touches: [{ identifier: 1, clientX: 260, clientY: 180 }] });
        await row.dispatchEvent('touchend', { changedTouches: [{ identifier: 1, clientX: 130, clientY: 181 }] });
      }
      await menu.waitFor();
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'hidden' });
    }
  };

  // Issues.
  await page.goto(url(state.routes.issues));
  const { list, sheet, pick, close } = issuesOf(ctx);
  const first = list.locator('[data-issue]').first();
  const link = first.getByRole('link');
  await link.waitFor();
  const title = (await link.innerText()).trim();
  if (phone) {
    assert.equal(await list.getByRole('checkbox').count(), 0);
    await byFinger(first, link);
    await pick(title, 'Select');
    await page.getByRole('heading', { level: 1, name: '1 selected' }).waitFor();
    await link.tap();
    await page.getByRole('heading', { level: 1, name: 'Select issues' }).waitFor();
    await button('Cancel selection').tap();
    await list.getByRole('checkbox').first().waitFor({ state: 'detached' });
  }
  await link.focus();
  await page.keyboard.press('Enter');
  // The issue takes the focus, so a screen reader says which one it is.
  await page.waitForFunction(() => document.activeElement?.matches('.issue-sheet h1'));
  assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), 'none');
  const field = sheet.getByRole('textbox', { name: 'Say something, or ask an AI' });
  await field.scrollIntoViewIfNeeded();
  await field.fill('Check the guest list');
  const send = await sheet.getByRole('button', { name: 'Send' }).boundingBox();
  assert.ok(send.y + send.height <= page.viewportSize().height);
  await sheet.getByRole('button', { name: 'Send' }).click();
  await sheet.getByText('Check the guest list', { exact: true }).first().waitFor();
  await close();
  // The keyboard is back on the row it came from.
  await page.waitForFunction((id) => document.activeElement?.closest('[data-issue]')?.dataset.issue === id, await first.getAttribute('data-issue'));

  // The Inbox.
  await page.goto(url(state.routes.inbox));
  const inbox = inboxOf(ctx);
  const item = rows.first();
  await item.waitFor();
  const show = async (view) => {
    await page.getByRole('button', { name: /^Show: / }).click();
    await page.getByRole('menuitem', { name: view, exact: true }).click();
  };
  await show('Done');
  await show('Waiting on you');
  await item.waitFor();
  assert.equal(await index.getByText('Updates', { exact: true }).count(), 0);
  await show('Everything');
  await item.waitFor();
  if (phone) {
    assert.equal(await rows.getByRole('checkbox').count(), 0);
    await button('Select').tap();
    const box = rows.getByRole('checkbox').first();
    await box.tap();
    assert.equal(await box.isChecked(), true);
    await button('Cancel selection').tap();
    await box.waitFor({ state: 'detached' });
    const update = rows.filter({ has: page.getByRole('button', { name: /^Actions for / }) }).first();
    if (await update.count()) await byFinger(update, update);
  }
  await item.focus();
  await page.keyboard.press('Enter');
  await inbox.sheet.waitFor();

  // Chat.
  await page.goto(url(state.routes.chat));
  if (phone) await button('Back to list').click();
  await index.getByText('launch', { exact: true }).waitFor();
  assert.equal(await rows.locator('[data-slot=row-description]').getByText('Launch', { exact: true }).count(), 0);
  if (phone) assert.equal(await index.locator('[data-active]').count(), 0);
  await index.getByText('launch', { exact: true }).click();
  await page.locator('[data-message]').first().waitFor();
  if (phone) {
    const feed = page.getByRole('log');
    await feed.waitFor();
    // The feed scrolls from its end, so its end is 0.
    await page.waitForFunction(() => Math.abs(document.querySelector('[role=log]').scrollTop) <= 1);
    const menus = page.locator('.msg-tools:visible');
    assert.equal(await menus.count(), 0);
    const messages = page.locator('[data-message]');
    await messages.first().click();
    assert.equal(await menus.count(), 1);
    await messages.last().focus();
    assert.equal(await menus.count(), 1);
    assert.ok(await messages.last().locator('.msg-tools').isVisible());
  } else {
    await button('Channel settings').click();
    await page.getByRole('dialog').waitFor();
  }
};

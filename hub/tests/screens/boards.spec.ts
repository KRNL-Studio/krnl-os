import { expect, settle, shot, test } from './app';

test('a canvas made from the Project plan template opens, and renaming it saves', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.boards));
  await settle(page);
  await expect(page.getByRole('main').getByRole('link', { name: 'Launch map' })).toBeVisible();

  await page.getByRole('main').getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('menuitem', { name: /^Canvas/ }).click();
  const dialog = page.getByRole('dialog', { name: 'New canvas' });
  await dialog.getByRole('button').filter({ hasText: 'A goal, its milestones, launch and risks' }).click();
  await expect(page).toHaveURL(/\/boards\/[a-z0-9]+$/);
  const name = page.getByRole('textbox', { name: 'Canvas name' });
  await expect(name).toHaveValue('Project plan');
  await expect(page.getByRole('button', { name: 'Present' })).toBeVisible();

  const renamed = `Venue plan ${app.stamp}`;
  await name.fill(renamed);
  await name.press('Enter');
  await settle(page);
  await shot(page, testInfo, 'board');
  await expect
    .poll(async () => {
      const { boards } = await app.rpc('query', 'boards:list', {
        workspaceId: app.ids.workspaceId,
        projectId: app.ids.projectId,
      });
      return boards.find((b: { name: string }) => b.name === renamed)?.cards;
    })
    .toBe(6);

  // Presented, it covers the whole window, the sidebar too.
  await page.getByRole('button', { name: 'Present', exact: true }).click();
  await expect(page.locator('[data-presenting]')).toBeVisible();
  expect(await page.evaluate(() => [20, 200, 500, 800].filter((y) => !document.elementFromPoint(30, y)?.closest('[data-presenting]')))).toEqual([]);

  await page.goto(app.url(app.routes.boards));
  await settle(page);
  await expect(page.getByRole('main').getByRole('link', { name: renamed })).toBeVisible();
});

test('a comment and a reply being written on a card are still there after the comments close', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const card = {
    id: 'cscope', x: 0, y: 0, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [{ id: 'k1', kind: 'text', text: 'Scope' }], children: [],
  };
  const board = JSON.stringify({ id: 'b', name: 'Plan', theme: 'paper', flow: false, links: [], arrows: [], cards: [card] });
  const boardId = await app.rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Notes ${app.stamp}`, board });
  await app.rpc('mutation', 'boardComments:add', { boardId, cardId: 'cscope', body: 'Is it too wide?' });
  const badge = page.frameLocator('iframe').getByRole('button', { name: '1 open comment on Scope' });
  const sheet = page.getByRole('dialog', { name: 'Comments on Scope' });
  const comment = sheet.getByRole('textbox', { name: 'Comment on this card' });
  const reply = sheet.getByRole('textbox', { name: 'Reply' });
  await page.goto(app.url(`${app.routes.project}/boards/${boardId}`));
  await badge.click();
  await comment.fill('Ask the printer');
  await sheet.getByRole('button', { name: 'Reply', exact: true }).click();
  await reply.fill('Yes, by half');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);

  await badge.click();
  await expect(comment).toHaveValue('Ask the printer');
  await sheet.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(reply).toHaveValue('Yes, by half');
  await sheet.getByRole('button', { name: 'Reply', exact: true }).click();
  await expect(reply).toHaveCount(0);
  await expect(sheet.getByText('Yes, by half')).toBeVisible();
  await sheet.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(sheet.getByText('Ask the printer')).toBeVisible();
  // Sent words are not offered again.
  await page.reload();
  await page.frameLocator('iframe').getByRole('button', { name: '2 open comments on Scope' }).click();
  await expect(sheet.getByText('Yes, by half')).toBeVisible();
  await expect(comment).toHaveValue('');
  await sheet.getByRole('button', { name: 'Reply', exact: true }).first().click();
  await expect(reply).toHaveValue('');
  const { threads } = await app.rpc('query', 'boardComments:list', { boardId });
  expect(threads.map((t: { comments: { body: string }[] }) => t.comments.map((c) => c.body))).toEqual([['Is it too wide?', 'Yes, by half'], ['Ask the printer']]);
});

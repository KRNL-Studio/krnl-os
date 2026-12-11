import { expect, settle, shot, test } from './app';

test('a board made from the Project plan template opens, and renaming it saves', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.boards));
  await settle(page);
  await expect(page.getByRole('link', { name: 'Launch map' })).toBeVisible();

  await page.getByRole('button', { name: /^New board/ }).click();
  const dialog = page.getByRole('dialog', { name: 'New board' });
  await dialog.getByRole('button').filter({ hasText: 'A goal, its milestones, launch and risks' }).click();
  await expect(page).toHaveURL(/\/boards\/[a-z0-9]+$/);
  const name = page.getByRole('textbox', { name: 'Board name' });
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

  await page.goto(app.url(app.routes.boards));
  await settle(page);
  await expect(page.getByRole('link', { name: renamed })).toBeVisible();
});

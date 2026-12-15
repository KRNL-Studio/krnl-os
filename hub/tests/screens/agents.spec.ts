import { expect, settle, shot, test } from './app';

test('Agents offers to connect a device, and Cancel leaves without one', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.agents));
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Agents' })).toBeVisible();
  await page.getByRole('button', { name: 'Connect a device' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Connect a device' });
  await expect(dialog.getByPlaceholder('MacBook, rog, office-linux')).toBeVisible();
  await expect(dialog.getByRole('button', { name: 'Get setup command' })).toBeVisible();
  await shot(page, testInfo, 'agents-connect');
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(dialog).toBeHidden();
});

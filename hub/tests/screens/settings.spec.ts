import { expect, settle, shot, test } from './app';

test('Settings switches the theme and lists the members', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.settings));
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();

  const theme = page.getByRole('radiogroup', { name: 'Theme' });
  await theme.getByRole('radio', { name: 'Dark' }).click();
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await shot(page, testInfo, 'settings-dark');
  // The choice is kept for the next visit.
  await page.reload();
  await settle(page);
  await expect(page.locator('html')).toHaveClass(/\bdark\b/);
  await theme.getByRole('radio', { name: 'Light' }).click();
  await expect(page.locator('html')).not.toHaveClass(/\bdark\b/);

  await page.getByRole('main').getByRole('link', { name: 'Members', exact: true }).click();
  await expect(page.getByText('Verify Owner (you)')).toBeVisible();
  await expect(page.getByText('verify@atlas.test')).toBeVisible();
});

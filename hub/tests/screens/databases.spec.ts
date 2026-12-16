import { expect, settle, shot, test } from './app';

test('a database shows its rows, and New row adds one', async ({ page, app }, testInfo) => {
  const name = `Launch tasks ${app.stamp}`;
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId: app.ids.workspaceId,
    projectId: app.ids.projectId,
    name,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'owner', name: 'Owner', type: 'text' },
    ],
  });
  await app.rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Book the venue', owner: 'Sam' }] });

  await page.goto(app.url(`${app.routes.project}/databases/${databaseId}`));
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name })).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'Book the venue' }).filter({ hasText: 'Sam' })).toBeVisible();

  await page.getByRole('button', { name: 'New row' }).click();
  const title = page.getByRole('textbox', { name: 'Name', exact: true });
  await expect(title).toBeFocused();
  await title.fill('Order lanyards');
  await title.press('Enter');
  await expect(page.getByRole('row').filter({ hasText: 'Order lanyards' })).toBeVisible();
  await shot(page, testInfo, 'database');
  await expect.poll(async () => (await app.rpc('query', 'databases:get', { databaseId })).database.rowCount).toBe(2);
});

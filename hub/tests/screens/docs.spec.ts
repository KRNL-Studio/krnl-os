import { expect, settle, shot, test } from './app';

test('Knowledge lists the Launch plan, and writing in it saves', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.knowledge));
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Knowledge' })).toBeVisible();
  await page.getByRole('link', { name: 'Launch plan' }).first().click();
  await settle(page);

  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Launch plan');
  const body = page.getByRole('textbox', { name: 'Document content' });
  await body.click();
  await page.keyboard.press('ControlOrMeta+End');
  const line = `Doors open at nine (${app.stamp}).`;
  await page.keyboard.press('Enter');
  await page.keyboard.type(line);
  await expect(body).toContainText(line);
  await shot(page, testInfo, 'doc');

  // The doc saves on its own a moment after typing stops.
  await expect
    .poll(async () => (await app.rpc('query', 'docs:get', { docId: app.ids.docId })).doc.markdown, { timeout: 15_000 })
    .toContain(line);
  await page.reload();
  await settle(page);
  await expect(page.getByRole('textbox', { name: 'Document content' })).toContainText(line);
});

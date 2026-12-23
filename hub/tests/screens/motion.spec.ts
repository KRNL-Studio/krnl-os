import { expect, test } from './app';

test('a signed-in document loads neither the landing page nor a serif face for the menu', async ({ app, page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(new URL(request.url()).pathname));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.url(app.routes.doc));
  const bar = page.locator('.page-bar');
  await expect.soft(bar).toHaveCSS('backdrop-filter', 'none');
  const surface = await bar.evaluate((el) => {
    const style = getComputedStyle(el);
    // The sheet the doc is on. The window behind it is the ground.
    return style.backgroundColor === getComputedStyle(el.closest('main')!).backgroundColor;
  });
  expect.soft(surface).toBe(true);
  await page.getByRole('button', { name: 'Page actions' }).click();
  await expect(page.getByText('Serif', { exact: true })).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  expect(requests.filter((path) => /source-serif.*\.woff2|\/Landing(?:-|\.tsx)/i.test(path))).toEqual([]);
});

test('a refused invite code returns focus to the field, with the code still there to correct', async ({ app, page }) => {
  // The answer waits, so the field can be seen while the core is asked.
  let answer = () => {};
  const asked = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/api/**', async (route) => {
    if (route.request().postData()?.includes('rooms:enter')) await asked;
    await route.continue();
  });
  await page.goto(app.url('/join'));
  const field = page.getByLabel('Invite code');
  await field.fill('ZZZZ2222');
  await expect(field).toBeDisabled();
  answer();
  await expect(page.getByRole('alert')).not.toBeEmpty();
  await expect(field).toHaveValue('ZZZZ2222');
  await expect(field).toBeFocused();
});

test('a failed bulk revoke leaves the selection and confirmation in place', async ({ app, page }) => {
  const label = `Review ${app.stamp}`;
  await app.rpc('mutation', 'keys:create', { workspaceId: app.ids.workspaceId, label });
  await page.route('**/api/rpc', async (route) => {
    const { calls } = route.request().postDataJSON();
    if (!calls.some((c: { path: string }) => c.path === 'keys:revokeMany')) return route.continue();
    await route.fulfill({ json: { results: calls.map(() => ({ status: 'error', errorMessage: 'Could not save.' })) } });
  });
  await page.goto(app.url(app.routes.settings + '/agents'));
  const box = page.getByRole('checkbox', { name: 'Select ' + label });
  await box.click();
  await page.getByRole('toolbar', { name: 'Selected keys' }).getByRole('button', { name: 'Revoke' }).click();
  const dialog = page.getByRole('alertdialog');
  const revoke = dialog.getByRole('button', { name: 'Revoke' });
  await revoke.click();
  await expect(page.locator('[data-sonner-toast]')).toBeVisible();
  await expect(revoke).toBeEnabled();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await expect(box).toBeChecked();
});

for (const gallery of [false, true]) {
  test(`${gallery ? 'A gallery cover' : 'A chat picture'} keeps its space until the link and image arrive`, async ({
    app,
    page,
  }) => {
    let path = app.routes.chat;
    if (gallery) {
      const databaseId = await app.rpc('mutation', 'databases:create', {
        workspaceId: app.ids.workspaceId,
        projectId: app.ids.projectId,
        name: `Pictures ${app.stamp}`,
        properties: [
          { id: 'title', name: 'Name', type: 'title' },
          { id: 'art', name: 'Art', type: 'files' },
        ],
      });
      await app.rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Launch artwork' }] });
      await app.rpc('mutation', 'databases:saveView', {
        databaseId,
        name: 'Gallery',
        type: 'gallery',
        visibility: 'shared',
        config: { settings: { coverProperty: 'art' } },
      });
      path = app.routes.project + '/databases/' + databaseId;
    }
    // Use the same local picture on each surface. Hold its link until the first layout is measured.
    const file = { name: 'Artwork.png', storageId: 'picture', contentType: 'image/png', size: 3200 };
    const link = Promise.withResolvers<void>();
    const source = gallery ? 'databases:view' : 'messages:list';
    await page.route('**/api/rpc', async (route) => {
      const paths = route
        .request()
        .postDataJSON()
        .calls.map((c: { path: string }) => c.path);
      if (!paths.includes(source) && !paths.includes('filesAccess:read')) return route.continue();
      const response = await route.fetch();
      const json = await response.json();
      for (const [i, name] of paths.entries()) {
        if (name === source) {
          const data = json.results[i].value;
          if (gallery) data.rows[0].values.art = [file.storageId];
          // The channel list also asks for the last message, and an empty channel has none.
          else if (data.page[0]) data.page[0].message.files = [file];
        }
        if (name === 'filesAccess:read') {
          await link.promise;
          json.results[i] = { status: 'success', value: { ...file, url: app.url('/icon-512.png') } };
        }
      }
      await route.fulfill({ response, json });
    });
    await page.goto(app.url(path));
    if (gallery) await page.getByText('Gallery', { exact: true }).click();
    const frame = gallery
      ? page.locator('article').filter({ hasText: 'Launch artwork' })
      : page.locator('[data-attached-picture]');
    await expect(frame).toBeVisible();
    const height = () => frame.evaluate((el) => el.getBoundingClientRect().height);
    const before = await height();
    link.resolve();
    await frame.locator('img').evaluate((img) => (img as HTMLImageElement).decode());
    expect(await height()).toBe(before);
    // The page may be asking for something as the test ends.
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });
}

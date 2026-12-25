import assert from 'node:assert/strict';

// A built app is needed for Vite's stylesheet loader and the browser's module cache.
export default async ({ page, url, state, shot, rpc }) => {
  assert.ok(state.built);
  const phone = page.viewportSize().width === 390;
  if (!phone) await page.setViewportSize({ width: 1440, height: 900 });
  let heads = 0;
  let documents = 0;
  page.on('request', (r) => {
    if (r.method() === 'HEAD') heads++;
    if (r.resourceType() === 'document') documents++;
  });
  const check = (name) => {
    console.log(name, { heads, documents });
    assert.deepEqual([heads, documents], [0, 1]);
    documents = 0;
  };
  const alert = page.getByRole('alert').first();
  const link = (name) => page.getByRole('link', { name, exact: true }).first();
  const missing = (route) => route.fulfill({ status: 404, body: '' });
  // Fails the first request only. Playwright's own `times: 1` takes the route away, and a request on its way then can hang for good.
  const once = (pattern, fail) => {
    let seen = 0;
    return page.route(pattern, (route) => ++seen === 1 ? fail(route) : route.continue());
  };
  const myIssues = url(state.routes.inbox.replace(/inbox$/, 'my-issues'));

  // The module loaded successfully. It is the render that fails.
  await once(/\/MyIssues-[^/]+\.js$/, (route) => route.fulfill({
    contentType: 'application/javascript',
    body: 'export function MyIssues() { throw new Error("Render invariant broke") }',
  }));
  await page.goto(myIssues);
  await alert.getByRole('button', { name: 'Try again' }).waitFor();
  assert.equal(await alert.getByRole('button', { name: 'Reload' }).count(), 0, 'Another load would not help');
  await shot('render-error');
  check('Render error');

  // The project's pages and workspace Chat all use Composer. Fail only the first request, made while the pointer is on the project.
  let requests = 0;
  await page.route(/\/Composer-[^/]+\.css$/, (route) => ++requests === 1 ? missing(route) : route.continue());
  await page.addInitScript(() => {
    window.failedStyle = new Promise((resolve) => {
      window.addEventListener('vite:preloadError', (e) => resolve(e.payload.message), { once: true });
    });
  });
  await page.goto(url(state.routes.inbox));
  if (phone) await link('Projects').click();
  // On a phone it is a poster, with its line about now in its name.
  await page.getByRole('link', { name: /^Launch/ }).first().hover();
  assert.match(await page.evaluate(() => window.failedStyle), /Composer-.*\.css/);
  await link('Chat').click();
  if (phone) await page.getByText('general', { exact: true }).click();
  await page.locator('[data-composer]').waitFor();
  const rules = await page.evaluate(() => [...document.styleSheets].find((s) => s.href?.includes('Composer-'))?.cssRules.length);
  console.log('Composer', { requests, rules });
  assert.ok(requests > 1);
  assert.ok(rules > 0);
  await shot('shared-styles');
  check('Shared stylesheet');

  // Losing the optional background tools must leave an uncommitted edit alone.
  const { workspaceId, projectId } = state.ids;
  const databaseId = await rpc('mutation', 'databases:create', {
    workspaceId, projectId, name: 'Draft check', properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  const { ids: [rowId] } = await rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Initial name' }] });
  const gate = Promise.withResolvers();
  await once(/\/KnowledgeWebMcp-[^/]+\.js$/, async (route) => {
    await gate.promise;
    await missing(route);
  });
  // On a phone the table is a list of cards. Edit the same field on the row's own page.
  const table = state.routes.project + '/databases/' + databaseId;
  await page.goto(url(phone ? table + '/rows/' + rowId : table), { waitUntil: 'domcontentloaded' });
  const cell = page.getByRole('textbox', { name: phone ? 'Row name' : 'Name', exact: true });
  try {
    if (!phone) {
      await page.getByText('Initial name', { exact: true }).first().waitFor();
      await page.getByRole('treegrid').press('Enter');
    }
    await cell.fill('Unsaved draft cell');
    const response = page.waitForResponse((r) => r.url().includes('/KnowledgeWebMcp-') && r.status() === 404);
    gate.resolve();
    await response;
    await page.waitForLoadState('networkidle');
    assert.equal(await cell.inputValue(), 'Unsaved draft cell');
    assert.ok(await cell.evaluate((e) => document.activeElement === e));
    assert.equal(await alert.count(), 0);
    await shot('draft-cell');
    check('Background import');
    const saved = page.waitForResponse((r) => r.url().endsWith('/api/rpc') && r.request().postData()?.includes('databases:rowsUpdate'));
    await cell.press('Enter');
    assert.ok((await saved).ok());
    const row = await rpc('query', 'databases:row', { databaseId, rowId });
    assert.ok(JSON.stringify(row).includes('Unsaved draft cell'));
  } finally {
    gate.resolve();
  }

  // An invalid module stays rejected in the same document.
  await once(/\/MyIssues-[^/]+\.js$/, (route) => route.fulfill({
    contentType: 'application/javascript', body: 'export function bad(<',
  }));
  await page.goto(myIssues);
  const reload = alert.getByRole('button', { name: 'Reload', exact: true });
  await reload.waitFor();
  check('Malformed module');
  await shot('malformed');
  await reload.click();
  await page.getByText('Issues assigned to you across all projects appear here.', { exact: true }).waitFor();
  check('Manual recovery');
};

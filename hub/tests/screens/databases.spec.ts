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
  // The keys are back on the table, and the marked cell alone says so.
  const table = page.getByRole('treegrid');
  await expect(table).toBeFocused();
  await expect(table).toHaveCSS('outline-style', 'none');
  await shot(page, testInfo, 'database');
  await expect.poll(async () => (await app.rpc('query', 'databases:get', { databaseId })).database.rowCount).toBe(2);
});

test('a table opens on the view it was left in, and a Timeline bar keeps its name on one line', async ({ page, app }, testInfo) => {
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId: app.ids.workspaceId,
    projectId: app.ids.projectId,
    name: `Bookings ${app.stamp}`,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'dates', name: 'Dates', type: 'date' },
    ],
  });
  const name = 'Hall for the summer show and the dinner after it';
  await app.rpc('mutation', 'databases:rowsAdd', {
    databaseId,
    rows: [{ title: name, dates: { start: '2026-10-08', end: '2026-10-12' } }],
  });
  for (const [view, type] of [['Month', 'calendar'], ['Plan', 'timeline']])
    await app.rpc('mutation', 'databases:saveView', { databaseId, name: view, type, visibility: 'shared', config: {} });
  await page.goto(app.url(`${app.routes.project}/databases/${databaseId}`));
  const views = page.getByRole('tablist', { name: 'Database views' });
  const plan = views.getByRole('tab', { name: 'Plan' });
  await expect(views.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true');
  await plan.click();
  const label = page.locator('.db-timeline-move .db-timeline-label');
  await expect(label).toHaveText(name);
  // One line of text, not several cut off by the bar.
  expect(await label.evaluate((el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).fontSize))).toBeLessThan(2);
  // The name has the bar but for its two ends, which are there to pull.
  const size = async (part: string) => (await page.locator(part).first().boundingBox())!;
  const bar = await size('.db-timeline-bar');
  expect((await size('.db-timeline-move .db-timeline-label')).width).toBeGreaterThan(bar.width - 30);
  await shot(page, testInfo, 'table-timeline');
  // On a phone the whole bar is one button, with the name in its middle.
  await page.setViewportSize({ width: 390, height: 844 });
  const small = await size('.db-timeline-bar');
  const words = await size('.db-timeline-phone .db-timeline-label');
  expect(Math.abs(words.y + words.height / 2 - (small.y + small.height / 2))).toBeLessThan(3);
  await page.setViewportSize({ width: 1365, height: 900 });

  await page.reload();
  await expect(plan).toHaveAttribute('aria-selected', 'true');
  // A row opened on a page of its own comes back to the same view.
  await page.goto(app.url(app.routes.project));
  await page.goBack();
  await expect(plan).toHaveAttribute('aria-selected', 'true');

  // A view that has gone leaves the table on its first one.
  const { views: all } = (await app.rpc('query', 'databases:open', { databaseId })) as { views: { _id: string; name: string }[] };
  await app.rpc('mutation', 'databases:deleteView', { databaseId, viewId: all.find((v) => v.name === 'Plan')!._id });
  await expect(plan).toHaveCount(0);
  await expect(views.getByRole('tab').first()).toHaveAttribute('aria-selected', 'true');
});

test('move, edit, cancel and replace a cell, then open the same rows as cards', async ({ page, app }) => {
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId: app.ids.workspaceId,
    projectId: app.ids.projectId,
    name: `Equipment ${app.stamp}`,
    properties: [
      { id: 'title', name: 'Item', type: 'title' },
      { id: 'amount', name: 'Count', type: 'number' },
    ],
  });
  await app.rpc('mutation', 'databases:rowsAdd', {
    databaseId,
    rows: [
      { title: 'Chair', amount: 18 },
      { title: 'Desk', amount: 6 },
    ],
  });
  await page.goto(app.url(`${app.routes.project}/databases/${databaseId}`));
  const grid = page.getByRole('treegrid');
  const canvas = grid.locator('canvas');
  await expect(canvas).toBeVisible();
  const rect = await canvas.boundingBox();
  const touch = { pointerType: 'touch', pointerId: 2, clientX: rect!.x + 12, clientY: rect!.y + 22 };
  await canvas.dispatchEvent('pointerdown', touch);
  await canvas.dispatchEvent('pointercancel', touch);
  await expect(grid.getByRole('checkbox', { checked: true })).toHaveCount(0);
  await grid.focus();
  await page.keyboard.press('ArrowRight');
  await page.keyboard.press('Enter');
  const field = page.getByRole('textbox', { name: 'Count', exact: true });
  await expect(field).toHaveValue('18');
  await field.fill('33');
  await field.press('Escape');
  await expect(grid).toBeFocused();
  await expect(grid.locator('[data-cell="0:1"]')).toContainText('18');
  await page.keyboard.type('24');
  await expect(field).toHaveValue('24');
  await field.press('Enter');
  await page.getByRole('radio', { name: 'Cards' }).click();
  const cards = page.getByRole('list', { name: 'Database rows' });
  await expect(cards.getByText('24')).toBeVisible();
  // A card is as tall as what it holds: 16 px round the text, the tick box clear of the title.
  const chair = cards.getByRole('listitem').filter({ hasText: 'Chair' });
  const box = (await chair.boundingBox())!;
  const text = (await chair.locator('.db-card-title').boundingBox())!;
  const last = (await chair.locator('dl').boundingBox())!;
  expect(Math.round(text.x - box.x)).toBe(16);
  expect(Math.round(box.y + box.height - last.y - last.height)).toBe(16);
  // Cards stay as cards the next time the table is opened.
  await page.reload();
  await expect(cards.getByText('24')).toBeVisible();
  await page.getByRole('radio', { name: 'Table' }).click();
  await expect(grid.getByRole('row').filter({ hasText: 'Chair' })).toContainText('24');
  await page.setViewportSize({ width: 390, height: 844 });
  const header = page.locator('.page-bar');
  const back = header.getByRole('button', { name: 'Docs' });
  await expect(back).toBeVisible();
  expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(page.locator('.db-title-row').getByRole('textbox', { name: 'Database name' })).toHaveValue('Equipment ' + app.stamp);
  await header.getByRole('radio', { name: 'Cards' }).click();
  await expect(page.getByRole('list', { name: 'Database rows' }).getByText('24')).toBeVisible();
});

test('a comment being written on a row is still there after the row closes, and goes once it is sent', async ({ page, app }) => {
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId: app.ids.workspaceId,
    projectId: app.ids.projectId,
    name: `Suppliers ${app.stamp}`,
    properties: [{ id: 'title', name: 'Name', type: 'title' }],
  });
  await app.rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Fern and Co' }] });
  await app.rpc('mutation', 'databases:saveView', { databaseId, name: 'Names', type: 'list', visibility: 'shared', config: {} });
  const comment = page.getByRole('textbox', { name: 'Comment on this row' });
  const openRow = async () => {
    await page.goto(app.url(`${app.routes.project}/databases/${databaseId}`));
    const names = page.getByRole('tab', { name: 'Names' });
    await names.click();
    await page.getByRole('main').getByText('Fern and Co', { exact: true }).click();
    await expect(comment).toBeVisible();
  };
  await openRow();
  await comment.fill('Ask them about June');
  await page.keyboard.press('Escape');
  await expect(comment).toHaveCount(0);
  await openRow();
  await expect(comment).toHaveValue('Ask them about June');

  await page.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(comment).toHaveValue('');
  await expect(page.getByRole('article').getByText('Ask them about June')).toBeVisible();
  await openRow();
  await expect(page.getByRole('article').getByText('Ask them about June')).toBeVisible();
  await expect(comment).toHaveValue('');
});

test('the button for a row that starts before the Timeline shows no piece of its bar, and brings the bar back', async ({ page, app }, testInfo) => {
  const { workspaceId, projectId } = app.ids;
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId,
    projectId,
    name: `Fair plan ${app.stamp}`,
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'when', name: 'When', type: 'date' },
    ],
  });
  const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
  await app.rpc('mutation', 'databases:rowsAdd', {
    databaseId,
    rows: [
      { title: 'Book the marquee', when: { start: day(-14), end: day(-10) } },
      { title: 'Print the posters', when: { start: day(-7), end: day(-3) } },
    ],
  });
  await app.rpc('mutation', 'databases:saveView', { databaseId, name: 'Plan', type: 'timeline', visibility: 'shared', config: {} });
  await page.goto(app.url(`${app.routes.project}/databases/${databaseId}`));
  await page.getByRole('tab', { name: 'Plan' }).click();

  const chip = page.getByRole('button', { name: 'Scroll to Book the marquee' });
  const [bar, whole] = ['Book the marquee', 'Print the posters'].map((name) => page.locator('.db-timeline-bar').filter({ has: page.getByRole('button', { name: `Move ${name}` }) }));
  await expect(chip).toBeVisible();
  await expect(bar).toHaveCSS('opacity', '0');
  await expect(whole).toHaveCSS('opacity', '1');
  await shot(page, testInfo, 'timeline-button');
  await chip.click();
  await expect(chip).toHaveCount(0);
  await expect(bar).toHaveCSS('opacity', '1');
});

test('an open database, row and doc name people without the list that each agent heartbeat changes', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const bea = await app.person('bea');
  const docId = await bea.rpc('mutation', 'docs:create', { workspaceId, projectId, title: `Door notes ${app.stamp}` });
  const properties = [
    { id: 'title', name: 'Name', type: 'title' },
    { id: 'who', name: 'Who', type: 'person' },
  ];
  const databaseId = await app.rpc('mutation', 'databases:create', { workspaceId, projectId, name: `Rota ${app.stamp}`, properties });
  const { ids } = await app.rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Doors', who: [bea.memberId] }] });

  // On a connection that saves data nothing is fetched for the places in the sidebar, so all that is asked is the page's own.
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { value: { saveData: true } }));
  const asked: string[] = [];
  page.on('request', (r) => {
    if (r.url().endsWith('/api/rpc')) asked.push(...(r.postDataJSON() as { calls: { path: string }[] }).calls.map((c) => c.path));
  });
  const main = page.getByRole('main');
  const places = {
    [`databases/${databaseId}`]: main.getByRole('row').filter({ hasText: 'Doors' }).filter({ hasText: 'Bea' }),
    [`databases/${databaseId}/rows/${ids[0]}`]: main.getByText('Bea').first(),
    [`docs/${docId}`]: main.getByText('by Bea').first(),
  };
  for (const [place, name] of Object.entries(places)) {
    asked.length = 0;
    await page.goto(app.url(`${app.routes.project}/${place}`));
    await expect(name, place).toBeVisible();
    expect(asked, place).toContain('members:mentionable');
    expect(asked, place).not.toContain('members:list');
  }
});

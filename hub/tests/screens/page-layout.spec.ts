import { expect, test } from './app';

test('a decision appears once on Now and leaves the latest edits for pages', async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
  const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Film' });
  await rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Script' });
  await rpc('mutation', 'decisions:create', { workspaceId, projectId, what: 'Shoot on film', why: 'For the colour' });
  await page.goto(app.url(`/w/${workspaceId}/p/${projectId}`));
  await expect(page.getByRole('region', { name: 'Decided' })).toContainText('Shoot on film');
  const edits = page.getByRole('region', { name: 'Latest edits' });
  await expect(edits).toContainText('Script');
  await expect(edits).not.toContainText('Shoot on film');
});

test('on a phone the covers stand apart, Plain has solid swatches and My issues lines up', async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  await page.setViewportSize({ width: 390, height: 844 });
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
  const root = app.url(`/w/${workspaceId}`);
  for (const name of ['Film', 'Print']) await rpc('mutation', 'projects:create', { workspaceId, name, color: '#4f46e5' });
  await page.goto(root + '/my-issues');
  const line = page.locator('.empty-page p');
  await expect(line).toBeVisible();
  expect((await line.boundingBox())!.x).toBe((await page.locator('.issues-head h1').boundingBox())!.x);
  await page.getByRole('button', { name: 'Browse projects' }).click();
  const covers = page.locator('.posters .poster');
  await expect(covers).toHaveCount(2);
  const [first, second] = await covers.evaluateAll((nodes) => nodes.map((n) => n.getBoundingClientRect()));
  expect(second.top - first.bottom).toBe(6);
  await expect(covers.first()).not.toHaveCSS('border-bottom-left-radius', '0px');
  await page.goto(root + '/projects/new');
  const colour = page.locator('.front-swatch').first();
  await expect(colour).toBeVisible();
  await page.locator('html').evaluate((el) => el.setAttribute('data-art', 'off'));
  await expect(colour).toHaveCSS('background-image', 'none');
});

test('a phone keeps the board name and a full back target', async ({ page, app }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.url(app.routes.board));
  await expect(page.getByRole('textbox', { name: 'Canvas name' })).toBeInViewport();
  const back = page.locator('.page-bar-up');
  await expect(back).toBeVisible();
  const box = (await back.boundingBox())!;
  expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
  // The title comes up beside it, on the same line.
  const line = await page.locator('.page-bar-title').evaluate((title) => getComputedStyle(title).lineHeight);
  await expect(back).toHaveCSS('line-height', line);
});

test('a phone gives the chosen AI equal margins and shows its device in Members', async ({ app, page }) => {
  const { workspaceId } = app.ids;
  const label = `desk-${app.stamp}`;
  const device = await app.rpc('mutation', 'keys:create', { workspaceId, label });
  try {
    const agent = `claude-code@${label}`;
    const response = await fetch(app.url('/api/agent'), {
      method: 'POST',
      headers: { authorization: `Bearer ${device.key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ agent, action: 'checkin', args: {} }),
    });
    expect(response.ok).toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(app.url(app.routes.agents));
    const current = page.locator('.ai-directory [aria-current]');
    await expect(current).toBeVisible();
    const card = (await current.boundingBox())!;
    const sheet = (await page.locator('.choice-index').boundingBox())!;
    expect(card.x - sheet.x).toBe(sheet.x + sheet.width - card.x - card.width);
    const members = await app.rpc('query', 'members:list', { workspaceId });
    const ai = members.find((m: { member: { name: string } }) => m.member.name === agent);
    await page.goto(app.url(app.routes.agents + '?agent=' + ai.member._id));
    await expect(page.getByRole('heading', { name: 'Claude Code', level: 1 })).toBeVisible();
    await expect(page.getByRole('heading', { name: 'Claude Code' })).toHaveCount(1);
    // On a computer it stands in the middle of the sheet, as other pages do.
    await page.setViewportSize({ width: 1440, height: 900 });
    const [body, whole] = [(await page.locator('main [data-slot=page-body]').boundingBox())!, (await page.locator('main').boundingBox())!];
    expect(Math.abs(body.x - whole.x - (whole.x + whole.width - body.x - body.width))).toBeLessThanOrEqual(1);
    await page.setViewportSize({ width: 390, height: 844 });
    // A large title needs a line taller than its letters, or the words below run into it.
    const [size, line] = await page.getByRole('heading', { name: 'Claude Code' }).evaluate((node) => {
      const style = getComputedStyle(node);
      return [parseFloat(style.fontSize), parseFloat(style.lineHeight)];
    });
    expect(line).toBeGreaterThan(size);
    for (const route of [app.routes.project + '/settings/members', app.routes.settings + '/people', app.routes.settings + '/devices']) {
      await page.goto(app.url(route));
      if (route.endsWith('/members')) await expect(page.getByRole('region', { name: 'AIs' })).toContainText(`Claude Code on ${label}`);
      const row = page.locator('.settings-panel [data-slot=list-row]').first();
      await expect(row).toBeVisible();
      const line = (await row.boundingBox())!;
      const text = (await page.locator('.choice-lead').boundingBox())!;
      expect([line.x, line.width]).toEqual([text.x, text.width]);
    }
  } finally {
    await app.rpc('mutation', 'keys:revoke', { keyId: device.id });
  }
});

test("a table's switch stands clear of a phone's bar, and a row's words start under its name", async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
  // More details than the name and the words beside them are tall.
  const details = Array.from({ length: 30 }, (_, i) => ({ id: `d${i}`, name: `Detail ${i}`, type: 'text' }));
  const properties = [{ id: 'title', name: 'Name', type: 'title' }, ...details];
  const databaseId = await rpc('mutation', 'databases:create', { workspaceId, name: 'Suppliers', properties });
  const row = { title: 'Harbour hall', ...Object.fromEntries(details.map(({ id }) => [id, 'Yes'])) };
  const { ids } = await rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [row] });
  const table = app.url(`/w/${workspaceId}/databases/${databaseId}`);
  await page.setViewportSize({ width: 1440, height: 1400 });
  await page.goto(`${table}/rows/${ids[0]}`);
  await expect(page.locator('.record-rail')).toContainText('Detail 29');
  const [name, words, rail] = await Promise.all(['title', 'main', 'rail'].map(async (part) => (await page.locator(`.record-${part}`).boundingBox())!));
  expect(rail.y + rail.height).toBeGreaterThan(words.y + 600);
  expect(words.y - name.y - name.height).toBeLessThan(24);
  // A detail's name and what was written for it are on one line.
  const [label, value] = await page.locator('.record-prop').first().evaluate((detail) =>
    ['dt', 'dd'].map((part) => {
      const range = document.createRange();
      range.selectNodeContents(document.createTreeWalker(detail.querySelector(part)!, NodeFilter.SHOW_TEXT).nextNode()!);
      return range.getBoundingClientRect().bottom;
    }),
  );
  expect(value).toBeCloseTo(label!, 1);

  // On a phone too, where the writing tools wait out of sight until there is writing, and then stand at the foot of the screen.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const body = page.locator('.record-main');
  const text = body.locator('.bn-editor');
  await expect(text).toBeVisible();
  expect((await text.boundingBox())!.y - (await body.boundingBox())!.y).toBeLessThan(10);
  await text.click();
  const tools = (await page.getByRole('toolbar', { name: 'Document tools' }).boundingBox())!;
  expect(tools.y + tools.height).toBe(844);

  await page.goto(table);
  const shape = page.getByRole('radiogroup', { name: 'Show as' });
  await expect(shape).toBeVisible();
  const [box, bar] = [(await shape.boundingBox())!, (await page.locator('.page-bar').boundingBox())!];
  expect(box.y - bar.y).toBeGreaterThanOrEqual(4);
  expect(bar.y + bar.height - box.y - box.height).toBeGreaterThanOrEqual(4);
  // What a finger can press is larger than what shows.
  const reach = await shape.getByRole('radio').first().evaluate((el) => parseFloat(getComputedStyle(el, '::after').height));
  expect(reach).toBeGreaterThanOrEqual(44);
});

test('My issues starts as near its title as Docs, and the way to all of them is large enough to press', async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
  const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Film' });
  const me = (await rpc('query', 'workspaces:get', { workspaceId })).me._id;
  await rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Script' });
  for (let i = 0; i < 9; i++) await rpc('mutation', 'issues:create', { projectId, title: `Scene ${i}`, status: 'todo', assigneeId: me });
  /** From the bottom of the page's name to the first words under it. */
  const under = async (path: string, first: string) => {
    await page.goto(app.url(`/w/${workspaceId}/${path}`));
    await expect(page.locator(first).first()).toBeVisible();
    return page.evaluate((first) => {
      const words = document.createRange();
      words.selectNodeContents(document.querySelector(first)!);
      const name = document.querySelector('main h1')!.getBoundingClientRect();
      return words.getBoundingClientRect().top - name.bottom;
    }, first);
  };
  const [mine, docs] = [await under('my-issues', '.issue-group h2'), await under('docs', '.papers')];
  expect(mine - docs).toBeLessThan(10);

  await page.goto(app.url(`/w/${workspaceId}/p/${projectId}`));
  const all = page.locator('.now').getByRole('link', { name: 'All 9' });
  await expect(all).toBeVisible();
  expect((await all.boundingBox())!.height).toBeGreaterThanOrEqual(24);
});

test("History's month is in the theme's own title font", async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
  await page.goto(app.url(`/w/${workspaceId}/history`));
  const month = page.locator('.activity').getByRole('heading').first();
  await expect(month).toBeVisible();
  await page.locator('html').evaluate((root) => root.style.setProperty('--font-heading', 'Georgia'));
  await expect(month).toHaveCSS('font-family', 'Georgia');
});

test('Settings lists the devices in use before the revoked ones', async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Studio' });
  await rpc('mutation', 'keys:create', { workspaceId, label: 'desk' });
  const lost = await rpc('mutation', 'keys:create', { workspaceId, label: 'lost-laptop' });
  await rpc('mutation', 'keys:revoke', { keyId: lost.id });
  await page.goto(app.url(`/w/${workspaceId}/settings/devices`));
  const rows = page.locator('.settings-panel [data-slot=list-row]').filter({ hasText: /desk|lost-laptop/ });
  await expect(rows).toHaveText([/desk/, /lost-laptop/]);
});

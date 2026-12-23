import { expect, test } from './app';

test('an app names its maker and reads its table without a connected AI', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId,
    projectId,
    name: `Bookings ${app.stamp}`,
    properties: [{ id: 'title', name: 'Item', type: 'title' }],
  });
  await app.rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Hall' }] });
  const title = `Bookings this week ${app.stamp}`;
  const { id } = await app.rpc('mutation', 'uiPages:create', {
    workspaceId,
    projectId,
    title,
    spec: {
      specVersion: 1,
      id: 'bookings',
      title,
      root: { type: 'kpi_card', id: 'count', title: 'Bookings', databaseId, aggregation: 'count', format: 'number' },
    },
  });
  await page.goto(app.url(`${app.routes.project}/apps/${id}`));
  await expect(page.getByLabel('App page name')).toHaveValue(title);
  await expect(page.getByText(/Made by Verify Owner on/)).toBeVisible();
  await expect(page.locator('[data-kpi-value]')).toHaveText('1');
  await expect(page.getByRole('button', { name: 'Ask for a change to this app' })).toHaveCount(0);
});

test('its blocks keep their shape on a computer and a phone', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const kinds = [
    { id: 'wait', name: 'Waiting', color: 'gray' },
    { id: 'half', name: 'Halfway', color: 'yellow' },
  ];
  const databaseId = await app.rpc('mutation', 'databases:create', {
    workspaceId,
    projectId,
    name: `Nights ${app.stamp}`,
    properties: [
      { id: 'title', name: 'Night', type: 'title' },
      { id: 'day', name: 'Day', type: 'date' },
      { id: 'hours', name: 'Hours', type: 'number' },
      { id: 'kind', name: 'Kind', type: 'select', settings: { options: kinds } },
    ],
  });
  // Figures of different lengths: 8, 7.75 and so on.
  const rows = Array.from({ length: 12 }, (_, i) => ({
    title: `Night ${i + 1}`,
    day: { start: `2026-${String(i + 1).padStart(2, '0')}-10` },
    hours: i % 2 ? 7.75 : 8,
    kind: i % 2 ? 'wait' : 'half',
  }));
  await app.rpc('mutation', 'databases:rowsAdd', { databaseId, rows });
  const chart = (id: string, chartType: string) => ({
    ...{ type: 'chart_block', id, title: id, databaseId, chartType, aggregation: 'avg', format: 'number' },
    ...{ groupByPropertyId: 'day', valuePropertyId: 'hours' },
  });
  const table = { type: 'data_table', id: 'table', databaseId, propertyIds: ['title', 'hours', 'kind'] };
  const calendar = { type: 'calendar_view', id: 'calendar', databaseId, datePropertyId: 'day', titlePropertyId: 'title' };
  const title = `Nights ${app.stamp}`;
  const { id } = await app.rpc('mutation', 'uiPages:create', {
    workspaceId,
    projectId,
    title,
    spec: {
      specVersion: 1,
      id: 'nights',
      title,
      root: {
        type: 'stack',
        id: 'root',
        children: [
          { type: 'grid', id: 'charts', columns: 2, children: [chart('Line', 'line'), chart('Bars', 'bar')] },
          {
            type: 'tabs',
            id: 'tabs',
            tabs: [
              { id: 'all', label: 'Everything I have slept', children: [table, calendar] },
              { id: 'two', label: 'Short', children: [{ ...table, id: 'again' }] },
            ],
          },
        ],
      },
    },
  });
  await page.goto(app.url(`${app.routes.project}/apps/${id}`));
  const card = (block: string) => page.locator(`[data-block-id="${block}"]`);
  const box = async (at: ReturnType<typeof card>) => (await at.boundingBox())!;
  const tracks = card('Bars').locator('[data-chart-bar]');
  await expect(tracks).toHaveCount(12);

  // Every bar is drawn on one scale, whatever the length of its figure.
  const widths = await tracks.evaluateAll((all) => all.map((t) => Math.round(t.getBoundingClientRect().width)));
  expect(new Set(widths).size, `tracks ${widths}`).toBe(1);

  // The line fills its card beside the taller bars.
  const line = await box(card('Line'));
  const plot = await box(card('Line').locator('svg'));
  expect(line.height).toBe((await box(card('Bars'))).height);
  expect(line.y + line.height - (plot.y + plot.height)).toBeLessThan(48);

  // A pill can be told from the card it is on.
  const fill = (at: ReturnType<typeof card>) => at.evaluate((e) => getComputedStyle(e).backgroundColor);
  for (const kind of ['Waiting', 'Halfway'])
    expect(await fill(card('table').getByText(kind, { exact: true }).first()), kind).not.toBe(await fill(card('table')));

  const entry = card('calendar').locator('li').first();
  expect((await box(entry)).height).toBeLessThan(40);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card('table').locator('li[data-row-id]')).toHaveCount(12);
  // A tab is as wide as its label, and the line under the open one is inside the box that scrolls.
  const tab = page.getByRole('tab', { name: 'Everything I have slept' });
  const label = await tab.evaluate((e) => {
    const words = document.createRange();
    words.selectNodeContents(e);
    const [outer, inner] = [e.getBoundingClientRect(), words.getBoundingClientRect()];
    return { inside: inner.left >= outer.left && inner.right <= outer.right, line: getComputedStyle(e, '::after').bottom };
  });
  expect(label).toEqual({ inside: true, line: '0px' });
  // A row is its name and its details, with no gap between them.
  const row = card('table').locator('li').first();
  const [name, details] = [await box(row.getByRole('button')), await box(row.locator('dl'))];
  expect(name.height).toBeLessThan(28);
  expect(details.y - (name.y + name.height)).toBeLessThan(8);
  // An entry is one touch high, and its title has more of the line than its date.
  expect((await box(entry)).height).toBe(44);
  expect((await box(entry.getByRole('button'))).width).toBeGreaterThan(180);
});

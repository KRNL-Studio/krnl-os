import type { Locator } from '@playwright/test';
import { expect, test } from './app';

const table = (app: { stamp: string; ids: { workspaceId: string; projectId: string } }, name: string, properties: object[]) => ({
  workspaceId: app.ids.workspaceId,
  projectId: app.ids.projectId,
  name: `${name} ${app.stamp}`,
  properties: [{ id: 'title', name: 'Item', type: 'title' }, ...properties],
});

test('an app names its maker and reads its table without a connected AI', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const databaseId = await app.rpc('mutation', 'databases:create', table(app, 'Bookings', []));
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
  await expect(page.getByRole('heading', { level: 1, name: title })).toBeVisible();
  await expect(page.getByText(/Made by Verify Owner on/)).toBeVisible();
  await expect(page.locator('[data-kpi-value]')).toHaveText('1');
  await expect(page.getByRole('button', { name: 'Ask for a change' })).toHaveCount(0);
});

test('an empty app asks for its first row where the rows will be, and its cover says what is in it at once', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const steps = { options: [{ id: 'want', name: 'Want to', color: 'blue' }, { id: 'done', name: 'Done', color: 'green' }] };
  const databaseId = await app.rpc('mutation', 'databases:create', table(app, 'Walks', [{ id: 'step', name: 'Step', type: 'status', settings: steps }]));
  const { id } = await app.rpc('mutation', 'uiPages:create', {
    workspaceId,
    projectId,
    title: `Walks ${app.stamp}`,
    spec: {
      specVersion: 1,
      id: 'walks',
      title: `Walks ${app.stamp}`,
      cover: {
        colour: '#2f9e5b',
        drawing: 'leaf',
        says: [{ say: '{left} to walk', figure: 'left', op: 'gt', value: 0 }, { say: 'Where to first?' }],
        figures: [{ name: 'left', databaseId, aggregation: 'count', filter: { propertyId: 'step', op: 'equals', value: 'want' } }],
      },
      root: {
        type: 'tabs',
        id: 'root',
        tabs: [
          {
            id: 'next',
            label: 'Next',
            children: [
              { type: 'list_view', id: 'next-list', title: 'To walk', databaseId, filter: { propertyId: 'step', op: 'equals', value: 'want' }, empty: 'Nothing planned.' },
              { type: 'action_button', id: 'add', label: 'Add a walk', action: { type: 'db_row_create', databaseId } },
            ],
          },
          { id: 'all', label: 'All', children: [{ type: 'data_table', id: 'table', title: 'Every walk', databaseId, propertyIds: ['title', 'step'] }] },
        ],
      },
    },
  });
  await page.goto(app.url(`${app.routes.project}/apps/${id}`));
  await expect(page.getByRole('heading', { level: 1, name: /Where to first\?/ })).toBeVisible();
  const list = page.locator('[data-block-id="next-list"]');
  const add = page.getByRole('button', { name: 'Add a walk' });
  await expect(add).toHaveCount(1);
  await expect(list.getByRole('button', { name: 'Add a walk' })).toBeVisible();

  // A row added from a list is one of those it shows.
  await list.getByRole('button', { name: `Add to Walks ${app.stamp}` }).click();
  const panel = page.getByRole('dialog', { name: 'Row page' });
  await panel.getByRole('textbox', { name: 'Row name' }).fill('The old sea wall');
  await panel.getByRole('textbox', { name: 'Row name' }).press('Enter');
  await panel.getByRole('button', { name: 'Close' }).click();
  await expect(list.getByRole('button', { name: 'The old sea wall' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 1, name: /1 to walk/ })).toBeVisible();
  // The page's own button is back in its place.
  await expect(list.getByRole('button', { name: 'Add a walk' })).toHaveCount(0);
  await expect(add).toBeVisible();

  // Its tabs are in the address, so a tab can be sent to someone.
  await page.getByRole('link', { name: 'All', exact: true }).click();
  await expect(page).toHaveURL(/\?tab=all$/);
  await page.reload();
  await expect(page.locator('[data-block-id="table"]').getByText('The old sea wall')).toBeVisible();
});

/** Each thing's own words, and where their box ends. Words of one size whose boxes end together stand on one line. */
const lines = (things: Locator) =>
  things.evaluateAll((all) =>
    all.flatMap((el) => {
      const text = [...el.childNodes].flatMap((n) => (n.nodeType === 3 ? [n] : [...n.childNodes])).find((n) => n.nodeType === 3 && n.nodeValue!.trim());
      if (!text) return [];
      const range = document.createRange();
      range.selectNodeContents(text);
      const { bottom } = range.getBoundingClientRect();
      return [{ size: getComputedStyle(text.parentElement!).fontSize, end: Math.round(bottom * 20) / 20 }];
    }),
  );
const level = (found: { size: string; end: number }[]) => new Set(found.map(({ size, end }) => `${size} ${end}`)).size;

test('words side by side on a cover sit on one line', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const title = `Hiring ${app.stamp}`;
  const spec = { specVersion: 1, id: 'hiring', title, root: { type: 'stack', id: 'root', children: [] } };
  const { id } = await app.rpc('mutation', 'uiPages:create', { workspaceId, projectId, title, spec });
  await page.goto(app.url(`${app.routes.project}/apps/${id}`));
  const up = page.getByRole('navigation', { name: 'Where this app is' });
  for (const size of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
    await page.setViewportSize(size);
    await expect(up).toHaveText(`Apps${title}`);
    const path = await lines(up.locator(':scope > *'));
    expect(path).toHaveLength(2);
    expect(level(path), JSON.stringify(path)).toBe(1);
  }

  // A project's tabs are links and Share is a button, in one row on every page but its first.
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(app.url(app.routes.issues));
  await expect(page.locator('.cover-share')).toHaveText('Share');
  const row = await lines(page.locator('.cover .cover-tab'));
  expect(row.length).toBeGreaterThan(2);
  expect(level(row), JSON.stringify(row)).toBe(1);
});

test('an app and a table side by side in Docs have their names on one line', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  await app.rpc('mutation', 'databases:create', table(app, 'Bookings', []));
  const title = `Bookings app ${app.stamp}`;
  const spec = { specVersion: 1, id: 'bookings', title, root: { type: 'stack', id: 'root', children: [] } };
  await app.rpc('mutation', 'uiPages:create', { workspaceId, projectId, title, spec });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(app.url(`${app.routes.project}/docs`));
  const cards = page.locator('.paper').filter({ hasText: app.stamp });
  await expect(cards).toHaveCount(2);
  // The table's picture is painted a moment after its card is there.
  await expect(cards.filter({ hasText: 'Bookings app' }).locator('.app-pic')).toBeVisible();
  await expect(cards.locator('.paper-pic > img')).toBeVisible();
  const [one, two] = await lines(cards.locator('.paper-name'));
  expect(two).toEqual(one);
});

test('its blocks keep their shape on a computer and a phone', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  const kinds = [
    { id: 'wait', name: 'Waiting', color: 'gray' },
    { id: 'half', name: 'Halfway', color: 'yellow' },
  ];
  const databaseId = await app.rpc('mutation', 'databases:create', table(app, 'Nights', [
    { id: 'day', name: 'Day', type: 'date' },
    { id: 'hours', name: 'Hours', type: 'number' },
    { id: 'kind', name: 'Kind', type: 'select', settings: { options: kinds } },
  ]));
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
  const rowsOf = { type: 'data_table', id: 'table', title: 'Every night', databaseId, propertyIds: ['title', 'day', 'hours', 'kind'] };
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
              { id: 'all', label: 'Everything I have slept', children: [rowsOf, calendar] },
              { id: 'two', label: 'Short', children: [{ ...rowsOf, id: 'again' }] },
            ],
          },
        ],
      },
    },
  });
  await page.goto(app.url(`${app.routes.project}/apps/${id}`));
  const card = (block: string) => page.locator(`[data-block-id="${block}"]`);
  const box = async (at: ReturnType<typeof card>) => (await at.boundingBox())!;

  // Twelve months, each with its name under it, and both charts from edge to edge of their half.
  await expect(card('Bars').getByRole('slider')).toHaveAttribute('aria-valuemax', '11');
  await expect(card('Bars').locator('.ui-names span')).toHaveText([/^Jan/, /^Feb/, /^Mar/, /^Apr/, /^May/, /^Jun/, /^Jul/, /^Aug/, /^Sept?/, /^Oct/, /^Nov/, /^Dec/]);
  for (const id of ['Line', 'Bars']) {
    const [whole, plot] = [await box(card(id)), await box(card(id).locator('svg').first())];
    expect(Math.abs(whole.width - plot.width), id).toBeLessThan(2);
  }
  expect((await box(card('Line'))).y).toBe((await box(card('Bars'))).y);
  // The arrow keys say each of them.
  await card('Bars').getByRole('slider').press('ArrowLeft');
  await expect(card('Bars').getByRole('slider')).toHaveAttribute('aria-valuetext', /^Nov.*: 8$/);

  // A pill can be told from the page it is on, by its fill or its edge.
  const clear = /, 0\)$|transparent/;
  for (const kind of ['Waiting', 'Halfway']) {
    const pill = card('table').locator('[data-slot="badge"]', { hasText: kind }).first();
    const [fill, edge] = await pill.evaluate((e) => [getComputedStyle(e).backgroundColor, getComputedStyle(e).borderTopColor]);
    expect(clear.test(fill) && clear.test(edge), `${kind}: ${fill}, ${edge}`).toBe(false);
  }
  const entry = card('calendar').locator('li').first();
  expect((await box(entry)).height).toBeLessThan(60);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(card('table').locator('li[data-row-id]')).toHaveCount(12);
  // A tab is as wide as its label.
  const tab = page.getByRole('tab', { name: 'Everything I have slept' });
  const inside = await tab.evaluate((e) => {
    const words = document.createRange();
    words.selectNodeContents(e);
    const [outer, inner] = [e.getBoundingClientRect(), words.getBoundingClientRect()];
    return inner.left >= outer.left && inner.right <= outer.right;
  });
  expect(inside).toBe(true);
  // A row is its name and its details, with no gap between them, and all of it takes the touch.
  const row = card('table').locator('li').first();
  const [name, details] = [await box(row.getByRole('button')), await box(row.locator('dl'))];
  expect(name.height).toBeLessThan(28);
  expect(details.y - (name.y + name.height)).toBeLessThan(8);
  // An entry is at least one touch high, and its title has more of the line than its date.
  expect((await box(entry)).height).toBeGreaterThanOrEqual(44);
  expect((await box(entry.locator('.ui-who'))).width).toBeGreaterThan(2 * (await box(entry.locator('time'))).width);

  // On the smallest phone nothing is off the side, once the drawings have the new width: they are told of it a frame later.
  await page.setViewportSize({ width: 320, height: 640 });
  await expect.poll(() => page.getByRole('main').evaluate((main) => main.scrollWidth - main.clientWidth)).toBeLessThanOrEqual(0);
});

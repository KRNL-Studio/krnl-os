// An AI makes an app over MCP from names alone. Its person opens the link it was given, adds a row from the page, sees it
// counted, changes another, and the database agrees. Then the way to it: the project's Apps tab, a template tried and made from
// the New app window, the list of all apps and Find.
// Run it with and without --phone.
import assert from 'node:assert/strict';
import { mcpClient } from './mcp-client.mjs';

const STATUSES = [
  { name: 'Want to watch', color: 'gray', group: 'todo' },
  { name: 'Watched', color: 'green', group: 'done' },
];
const FILMS = [
  { Film: 'The Salt Road', Status: 'Watched', Rating: 9 },
  { Film: 'Two Winters', Status: 'Watched', Rating: 7 },
  { Film: 'Paper Boats', Status: 'Want to watch' },
];
const watched = { propertyId: 'Status', op: 'equals', value: 'Watched' };

export default async function aiMadeApps(ctx) {
  const { page, url, settle, shot, state, rpc } = ctx;
  const phone = page.viewportSize().width < 768;
  const tool = await mcpClient(ctx, 'Claude');
  const { id: databaseId } = await tool('db_create', {
    name: 'Films',
    properties: [
      { name: 'Film', type: 'title' },
      { name: 'Status', type: 'status', settings: { options: STATUSES } },
      { name: 'Rating', type: 'number' },
    ],
  });
  await tool('db_rows_add', { database: databaseId, rows: FILMS });

  // No ids and no version, and a condition on an option by its name: what an AI writes when it knows only the words.
  const app = await tool('ui_page_create', {
    title: 'Films',
    spec: {
      title: 'Films',
      root: {
        type: 'stack',
        children: [
          {
            type: 'grid',
            columns: 2,
            children: [
              { type: 'kpi_card', title: 'Watched', databaseId, aggregation: 'count', filter: watched },
              { type: 'kpi_card', title: 'Average rating', databaseId, aggregation: 'avg', propertyId: 'Rating' },
            ],
          },
          { type: 'action_button', label: 'Add a film', action: { type: 'db_row_create', databaseId } },
          {
            type: 'list_view',
            title: 'To watch',
            databaseId,
            filter: { propertyId: 'Status', op: 'equals', value: 'Want to watch' },
            press: { label: 'Seen', values: { Status: 'Watched' } },
          },
          { type: 'data_table', title: 'All films', databaseId, propertyIds: ['Film', 'Status', 'Rating'] },
        ],
      },
    },
  });
  // A page that cannot be made says why, in the words the AI used.
  await assert.rejects(
    tool('ui_page_create', {
      spec: { title: 'Wrong', root: { type: 'stack', children: [{ type: 'data_table', databaseId, propertyIds: ['Score'], title: 'x' }] } },
    }),
    /Score/,
  );

  await page.goto(url(new URL(app.url).pathname));
  await settle();
  const main = page.getByRole('main');
  const figure = (title) => main.locator('[data-ui-block="kpi_card"]', { hasText: title }).locator('[data-kpi-value]');
  const shows = async (title, value) => {
    await figure(title).getByText(value, { exact: true }).waitFor();
  };
  await shows('Watched', '2');
  await shows('Average rating', '8');
  await shot('ai-app');

  // A button on a row puts it right in one press, and the note about it takes that back.
  const toWatch = main.locator('[data-ui-block="list_view"]', { hasText: 'To watch' });
  await toWatch.getByRole('button', { name: 'Seen' }).click();
  await shows('Watched', '3');
  await toWatch.getByText('Paper Boats').waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Undo' }).click();
  await shows('Watched', '2');
  await toWatch.getByText('Paper Boats').waitFor();

  // The button adds a row and opens it with its name ready to type and its fields there to fill in.
  const panel = page.getByRole('dialog', { name: 'Row page' });
  await main.getByRole('button', { name: 'Add a film' }).click();
  const name = panel.getByRole('textbox', { name: 'Row name' });
  await name.waitFor();
  await name.fill('The Lamplighter');
  await name.press('Enter');
  await panel.getByRole('button', { name: 'Edit Status' }).first().click();
  await page.getByRole('option', { name: 'Watched' }).click();
  await panel.getByRole('button', { name: 'Edit Rating' }).first().click();
  await panel.getByRole('textbox', { name: 'Rating' }).fill('5');
  await panel.getByRole('textbox', { name: 'Rating' }).press('Enter');
  await shot('ai-app-new-row');
  await panel.getByRole('button', { name: 'Close' }).click();
  await panel.waitFor({ state: 'hidden' });
  await shows('Watched', '3');
  await shows('Average rating', '7');

  // Pressed by mistake: closing a row nobody filled in takes it away again.
  const row = main.getByRole('row');
  const before = await row.count();
  await main.getByRole('button', { name: 'Add a film' }).click();
  await name.waitFor();
  await panel.getByRole('button', { name: 'Close' }).click();
  await panel.waitFor({ state: 'hidden' });
  await main.getByRole('button', { name: 'Untitled' }).waitFor({ state: 'detached' });
  assert.equal(await row.count(), before);

  // A row on the page opens in the same panel.
  await main.getByRole('table').getByRole('button', { name: 'Paper Boats' }).click();
  await panel.getByRole('button', { name: 'Edit Status' }).first().click();
  await page.getByRole('option', { name: 'Watched' }).click();
  await panel.getByRole('button', { name: 'Close' }).click();
  await panel.waitFor({ state: 'hidden' });
  await shows('Watched', '4');
  await shot('ai-app-counted');

  const { rows } = await tool('db_query', { database: databaseId });
  const saved = Object.fromEntries(rows.map((r) => [(r.values ?? r).Film, (r.values ?? r).Status]));
  assert.deepEqual(saved, { 'The Salt Road': 'Watched', 'Two Winters': 'Watched', 'Paper Boats': 'Watched', 'The Lamplighter': 'Watched' });
  await page.reload();
  await settle();
  await shows('Watched', '4');

  // ---- Somebody who has never seen an app finds out what one is, and then finds the one that is there. ----
  const { workspaceId } = state.ids;
  // A project of its own, so there is nothing in it the next time either.
  const home = `Home ${Date.now().toString(36)}`;
  const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: home });
  const heading = (name) => page.getByRole('heading', { level: 1, name, exact: typeof name === 'string' });
  const apps = async () => {
    await page.goto(url(`/w/${workspaceId}/p/${projectId}`));
    await settle();
    const tabs = page.getByRole('navigation', { name: `${home} pages` });
    if (phone) {
      await tabs.getByRole('button', { name: 'More' }).click();
      await page.getByRole('menuitem', { name: 'Apps', exact: true }).click();
    } else await tabs.getByRole('link', { name: 'Apps', exact: true }).click();
    await heading('Apps').waitFor();
    await settle();
    assert.equal(await tabs.locator('[aria-current=page]').innerText(), 'Apps');
  };
  await apps();
  await main.getByText('No apps yet').waitFor();
  await shot('apps-none');
  await main.getByRole('button', { name: 'New app' }).first().click();
  // A template is tried with made-up rows before there is anything to keep.
  const maker = page.getByRole('dialog', { name: 'New app' });
  await maker.getByRole('button', { name: /^Trips/ }).click();
  // The window goes by the template's name while it is tried.
  const tried = page.getByRole('dialog', { name: 'Trips' });
  await tried.getByText('Flight to Lisbon', { exact: true }).filter({ visible: true }).first().waitFor();
  await shot('apps-try');
  await tried.getByRole('button', { name: 'Make this app' }).click();
  await tried.waitFor({ state: 'detached' });
  await heading(/Where to next\?/).waitFor();
  assert.equal(await main.getByText('Flight to Lisbon').count(), 0, 'the made-up rows stay behind');
  await settle();
  await shot('apps-made');

  const { id: habits } = await tool('db_create', { name: 'Habits', project: projectId, properties: [{ name: 'Habit', type: 'title' }] });
  await tool('ui_page_create', {
    project: projectId,
    title: 'Habits',
    spec: { title: 'Habits', root: { type: 'stack', children: [{ type: 'data_table', title: 'Every habit', databaseId: habits, propertyIds: ['Habit'] }] } },
  });
  await apps();
  // A project has as many apps as it likes.
  await main.getByRole('link', { name: 'Habits' }).waitFor();
  await main.getByRole('link', { name: 'Trips' }).waitFor();
  assert.equal(await main.getByRole('link', { name: 'Films' }).count(), 0, 'the other app is not in this project');
  await shot('apps-project');
  await main.getByRole('link', { name: 'Habits' }).click();
  await heading('Habits').waitFor();
  await page.getByRole('navigation', { name: 'Where this app is' }).getByLabel('Apps').click();
  await heading('Apps').waitFor();

  // Find says what it is, and leads to all of them.
  const words = page.getByRole('dialog', { name: 'Find or do anything' }).getByRole('combobox');
  const find = async (typed, option) => {
    await page.keyboard.press('ControlOrMeta+k');
    await words.fill(typed);
    await page.getByRole('option', { name: option }).first().waitFor();
  };
  await find('habits', new RegExp(`^Habits.*App · ${home}`));
  await shot('apps-find');
  await page.keyboard.press('Escape');
  await words.waitFor({ state: 'detached' });
  await find('apps', /^Apps.*Go/);
  await page.getByRole('option', { name: /^Apps.*Go/ }).click();
  await heading('Apps').waitFor();
  assert.equal(new URL(page.url()).pathname, `/w/${workspaceId}/apps`);
  // Pinned ones stand first and a long list is drawn as it is scrolled, so earlier runs can push these far down.
  const drawn = (name) => {
    const at = document.querySelector('main');
    if ([...at.querySelectorAll('a')].some((a) => a.textContent.includes(name))) return true;
    at.scrollTo(0, at.scrollTop + at.clientHeight < at.scrollHeight - 1 ? at.scrollTop + at.clientHeight : 0);
    return false;
  };
  for (const name of ['Films', 'Habits']) await page.waitForFunction(drawn, name, { polling: 200 });
  await main.evaluate((at) => at.scrollTo(0, 0));
  await settle();
  await shot('apps-all');
}

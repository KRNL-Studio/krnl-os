// An AI makes an app over MCP from names alone. Its person opens the link it was given, adds a row from the page, sees it
// counted, changes another, and the database agrees. Run it with and without --phone.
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
  const { page, url, settle, shot } = ctx;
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
  await main.getByRole('button', { name: 'Paper Boats' }).click();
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
}

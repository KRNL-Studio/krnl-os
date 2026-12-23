// A CSV file with commas, quotes, line breaks and an empty cell goes into a database as it was written.
import assert from 'node:assert/strict';

const CSV = 'Name,Notes,City\r\n"Bell, Ada","She said ""ship it"".\nThen she did.",Leeds\r\nOmar,,"Cork, Ireland"\r\n"Zoë 🎉",plain,Kraków\r\n';
const ROWS = [
  ['Bell, Ada', 'She said "ship it".\nThen she did.', 'Leeds'],
  ['Omar', '', 'Cork, Ireland'],
  ['Zoë 🎉', 'plain', 'Kraków'],
];

export default async ({ page, url, state, settle, shot, rpc }) => {
  const { workspaceId, projectId } = state.ids;
  const databaseId = await rpc('mutation', 'databases:create', {
    workspaceId,
    projectId,
    name: 'Guests',
    properties: [
      { id: 'title', name: 'Name', type: 'title' },
      { id: 'notes', name: 'Notes', type: 'text' },
      { id: 'city', name: 'City', type: 'text' },
    ],
  });
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/databases/${databaseId}`));
  await settle();
  await page.getByRole('button', { name: 'Database actions' }).first().click();
  await page.getByRole('menuitem', { name: 'Import CSV' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('CSV file').setInputFiles({ name: 'guests.csv', mimeType: 'text/csv', buffer: Buffer.from(CSV) });
  await dialog.getByText('3 rows · 3 columns').waitFor();
  await shot('csv-read');
  await dialog.getByRole('button', { name: 'Import rows' }).click();
  await page.getByText('3 rows imported').first().waitFor();
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  await page.getByText('Bell, Ada').first().waitFor();
  await shot('csv-imported');
  const { rows } = await rpc('query', 'databases:view', { databaseId, request: { limit: 10 } });
  const cells = rows.map(({ values }) => ['title', 'notes', 'city'].map((id) => values[id] ?? ''));
  assert.deepEqual(cells.sort(), [...ROWS].sort());
};

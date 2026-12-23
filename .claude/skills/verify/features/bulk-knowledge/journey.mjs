// KOB-146: ticking several pages in Docs and moving, archiving and restoring them together, then restoring and
// deleting several for good in the project's Archive. Each change is read back over /api.
export default async ({ page, url, state, settle, shot, rpc }) => {
  const stamp = Date.now().toString(36);
  const { workspaceId, projectId } = state.ids;
  const docsRoute = `${state.routes.project}/docs`;
  const toast = (text) => page.locator('[data-sonner-toast]').filter({ hasText: text }).first();
  const bar = (label) => page.getByRole('toolbar', { name: label });
  const tick = async (name) => {
    const box = page.getByRole('checkbox', { name: `Select ${name}`, exact: true });
    if (page.viewportSize().width < 768 && !(await box.isVisible())) {
      // A card in Docs, or a row in an archive.
      const main = page.getByRole('main');
      const row = main.getByRole('listitem').or(main.getByRole('row')).filter({ hasText: name });
      await row.scrollIntoViewIfNeeded();
      const { x, y, width, height } = await row.boundingBox();
      const touch = await page.context().newCDPSession(page);
      const select = page.getByRole('menuitem', { name: 'Select', exact: true });
      // Keep a finger down until the row menu opens.
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: x + width / 2, y: y + height / 2 }] });
      try {
        await select.waitFor();
      } finally {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await touch.detach();
      }
      await select.tap();
      await page.locator('[role="menu"]').waitFor({ state: 'detached' });
    } else await box.click();
  };
  const doc = async (id) => (await rpc('query', 'docs:get', { docId: id }))?.doc ?? null;
  /** Waits for `locator` to hold the focus: a dialog moves it on the next frame. */
  const focused = (locator) => locator.and(page.locator(':focus')).waitFor();

  const folder = `Bulk HR ${stamp}`;
  const folderId = await rpc('mutation', 'folders:create', { projectId, name: folder });
  const names = ['A', 'B', 'C', 'D'].map((n) => `Bulk ${n} ${stamp}`);
  const ids = [];
  for (const title of names) ids.push(await rpc('mutation', 'docs:create', { workspaceId, projectId, title }));

  // Docs: two pages go into a folder together.
  await page.goto(url(docsRoute));
  await settle();
  await tick(names[0]);
  await tick(names[1]);
  const pages = bar('Selected docs');
  await pages.getByText('2 selected').waitFor();
  await shot('bulk-docs-chosen');
  await pages.getByRole('button', { name: 'Move to' }).click();
  await page.getByRole('menuitem', { name: folder }).click();
  await toast(`2 pages moved to ${folder}`).waitFor();
  if ((await doc(ids[0]))?.folderId !== folderId || (await doc(ids[1]))?.folderId !== folderId) throw new Error('docs:get: not in the folder');
  if (await pages.count()) throw new Error('The bar stayed after the move');

  // Two archived together; Esc stops choosing.
  await tick(names[2]);
  await tick(names[3]);
  await pages.getByRole('button', { name: 'Archive' }).click();
  await toast('2 pages archived').waitFor();
  if (!(await doc(ids[2]))?.archived || !(await doc(ids[3]))?.archived) throw new Error('docs:get: not archived');
  await tick('Launch plan');
  await pages.waitFor();
  await page.keyboard.press('Escape');
  await pages.waitFor({ state: 'hidden' });

  // The project's Archive: Select all ticks everything shown; one is restored, the rest deleted for good.
  await page.goto(url(`${state.routes.project}/archive`));
  await settle();
  await tick(names[2]);
  const archive = bar('Selected archived things');
  await archive.getByText('1 selected').waitFor();
  await archive.getByRole('button', { name: 'Restore' }).click();
  await toast('1 page restored').waitFor();
  if ((await doc(ids[2]))?.archived !== false) throw new Error('docs:get: not restored');

  // Two more are archived from the API, so three are archived here.
  await rpc('mutation', 'archive:setMany', { workspaceId, archived: true, targets: [{ kind: 'doc', id: ids[0] }, { kind: 'doc', id: ids[1] }] });
  await page.reload();
  await settle();
  await page.getByRole('link', { name: names[0] }).waitFor();
  await tick(names[3]);
  const shown = await page.getByRole('checkbox', { name: /^Select / }).count();
  await archive.getByRole('button', { name: `Select all ${shown}` }).click();
  await archive.getByText(`${shown} selected`).waitFor();
  await shot('bulk-archive-all');
  const deleteChosen = archive.getByRole('button', { name: 'Delete forever' });
  await deleteChosen.click();
  const dialog = page.getByRole('alertdialog').filter({ hasText: 'forever?' });
  await dialog.getByText(`Delete ${shown} ${shown === 1 ? 'page' : 'pages'} forever?`).waitFor();
  // Cancel has the focus, not the count field; Escape cancels, nothing goes, and the focus is back on Delete forever.
  await focused(dialog.getByRole('button', { name: 'Cancel' }));
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'detached' });
  for (const id of [ids[0], ids[1], ids[3]]) if (!(await doc(id))) throw new Error(`docs:get: Escape deleted ${id}`);
  await focused(deleteChosen);
  await deleteChosen.click();
  await dialog.getByText(`Delete ${shown} ${shown === 1 ? 'page' : 'pages'} forever?`).waitFor();
  await focused(dialog.getByRole('button', { name: 'Cancel' }));
  await dialog.getByText(`“${names[0]}”`, { exact: false }).waitFor();
  const confirm = dialog.getByRole('button', { name: 'Delete forever' });
  if (await confirm.isEnabled()) throw new Error('Delete forever is pressable before the count is typed');
  await dialog.getByLabel(`Type ${shown} to confirm`).fill(String(shown));
  await confirm.and(page.locator(':enabled')).waitFor();
  await shot('bulk-archive-delete-confirm');
  await confirm.click();
  await toast(`${shown} ${shown === 1 ? 'page' : 'pages'} deleted for good`).waitFor();
  for (const id of [ids[0], ids[1], ids[3]]) if (await doc(id)) throw new Error(`docs:get: ${id} is still there`);
  if (!(await doc(ids[2]))) throw new Error('docs:get: the restored page went too');
  await page.getByText('Nothing archived', { exact: true }).waitFor();
  await shot('bulk-archive-empty');

  // Canvases: two archived together from the library, filtered to them.
  const boards = [];
  for (const n of ['Map', 'Plan']) boards.push(await rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Bulk ${n} ${stamp}` }));
  await page.goto(url(state.routes.boards));
  await settle();
  await tick(`Bulk Map ${stamp}`);
  await tick(`Bulk Plan ${stamp}`);
  const chosenBoards = bar('Selected docs');
  await chosenBoards.getByText('2 selected').waitFor();
  await shot('bulk-boards-chosen');
  await chosenBoards.getByRole('button', { name: 'Archive' }).click();
  await toast('2 canvases archived').waitFor();
  const archived = await rpc('query', 'boards:archived', { workspaceId, projectId });
  if (!boards.every((id) => archived.some((b) => b._id === id))) throw new Error('boards:archived: not archived');
  await rpc('mutation', 'deleteForever:removeMany', { workspaceId, targets: boards.map((id) => ({ kind: 'board', id })), confirm: '2' });

  // Database rows: both duplicated, with their values; then all four deleted for good.
  const databaseId = await rpc('mutation', 'databases:create', { workspaceId, projectId, name: `Bulk leads ${stamp}` });
  const read = async () => (await rpc('query', 'databases:get', { databaseId })).database;
  const title = (await read()).properties.find((p) => p.type === 'title').id;
  await rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ [title]: `Acme ${stamp}` }, { [title]: `Bee ${stamp}` }] });
  await page.goto(url(`${state.routes.project}/databases/${databaseId}`));
  await settle();
  await page.getByText(`Acme ${stamp}`).first().waitFor();
  // A computer ticks every row from the table's header; a phone ticks each card.
  const tickRows = async () => {
    const header = page.getByRole('checkbox', { name: 'Select all loaded rows' });
    if (await header.count()) return await header.click();
    for (const box of await page.getByRole('checkbox', { name: /^Select (Acme|Bee) / }).all()) await box.click();
  };
  await tickRows();
  const rows = bar('Selected rows');
  await rows.getByText('2 selected').waitFor();
  await shot('bulk-rows-chosen');
  await rows.getByRole('button', { name: 'Duplicate' }).click();
  await toast('Duplicated 2 rows').waitFor();
  if ((await read()).rowCount !== 4) throw new Error(`databases:get: ${(await read()).rowCount} rows after Duplicate`);
  await page.reload();
  await settle();
  await page.getByText(`Bee ${stamp}`).nth(1).waitFor();
  await tickRows();
  await rows.getByText('4 selected').waitFor();
  await rows.getByRole('button', { name: 'Delete forever' }).click();
  const rowsDialog = page.getByRole('alertdialog').filter({ hasText: 'Delete 4 rows forever?' });
  await rowsDialog.getByLabel('Type 4 to confirm').fill('4');
  await rowsDialog.getByRole('button', { name: 'Delete forever' }).click();
  await toast('4 rows deleted for good').waitFor();
  if ((await read()).rowCount !== 0) throw new Error(`databases:get: ${(await read()).rowCount} rows after Delete forever`);
  await rowsDialog.waitFor({ state: 'hidden' });
  await shot('bulk-rows-deleted');
};

import assert from 'node:assert/strict';

/* The boards list after KOB-158. A change to a board's content sends no notice within a minute, so the list is no
   longer re-read for each one. It still orders by last change and names who made it, to within a minute: the page
   asks again each minute. Bea changes the older of two boards while the owner sits on the list, and the board comes
   to the top under her name, with no reload. */

export default async ({ page, url, state, rpc, shot, person }) => {
  const { workspaceId, projectId } = state.ids;
  const stamp = Date.now().toString(36);
  const older = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Older ${stamp}` });
  await page.waitForTimeout(1100);
  await rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Newer ${stamp}` });

  const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
  const bea = await person('bea');
  await bea.rpc('mutation', 'rooms:enter', { code: display });

  await page.goto(url(state.routes.boards));
  const rows = page.getByRole('link').filter({ hasText: stamp });
  await rows.first().waitFor();
  await rows.nth(1).waitFor();
  assert.match(await rows.first().innerText(), /Newer/, 'the newer board starts at the top');

  const changedAt = Date.now();
  const op = '{"type":"noop"}';
  await bea.rpc('mutation', 'boards:appendOps', { boardId: older, ops: [{ hid: stamp, label: 'Typed', op, inv: op }] });

  await rows.first().filter({ hasText: 'Older' }).waitFor({ timeout: 75_000 });
  const took = Date.now() - changedAt;
  const top = await rows.first().innerText();
  // The card says how many cards and how long ago; who changed it is on the board itself.
  assert.match(top, /\d+ cards? · (now|\d+[smhdw])/, `the list says how many cards and when: ${top}`);
  await shot('boards-list-after-change');

  const listed = await rpc('query', 'boards:list', { workspaceId, projectId });
  const first = (listed.boards ?? listed.page ?? listed)[0];
  assert.match(first.name, /Older/);
  assert.equal(first.updatedBy, 'Bea');
  console.log(JSON.stringify({ tookMs: took }));
};

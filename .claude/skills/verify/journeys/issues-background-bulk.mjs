// A bulk change past 500 issues (KOB-153): Select all, change the status, watch it go on in pieces, and Undo
// the whole of it. What the screen says is read back from the API.
import assert from 'node:assert/strict';
import { issuesOf } from './issues-list.mjs';

const COUNT = 620;
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
/** Until the toast and the selection bar have stopped moving: the toast slides in, the bar makes room for it. Only
 *  theirs: the list goes on animating rows for longer than the toast stays. */
const still = (page) =>
  page.evaluate(() =>
    Promise.all(
      [...document.querySelectorAll('[data-sonner-toast], .selection-bar')]
        .flatMap((el) => el.getAnimations({ subtree: true }))
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );

export default async (ctx) => {
  const { page, url, state, settle, shot, rpc } = ctx;
  const { list: shown, row, pick } = issuesOf(ctx);
  const projectId = state.ids.projectId;
  const list = () => rpc('query', 'issues:list', { projectId });
  // Filed under one label, so this run's issues are all that the list shows. Paced to stay under the rpc limit.
  const label = `bulk${Date.now().toString(36)}`;
  for (let i = 0; i < COUNT; i += 15) {
    await Promise.all(
      Array.from({ length: Math.min(15, COUNT - i) }, (_, n) =>
        rpc('mutation', 'issues:create', { projectId, title: `Bulk ${i + n}`, labels: [label], status: 'todo' }),
      ),
    );
    await pause(800);
  }

  await page.goto(`${url(state.routes.issues)}?q=${label}`);
  await settle();
  // The filter has applied: this run's issues show, and the seeded one does not.
  await shown.getByRole('link', { name: /^Bulk \d+$/ }).first().waitFor();
  assert.equal(await shown.getByRole('link', { name: 'Write the launch checklist' }).count(), 0);
  // Only what is on the screen is drawn.
  assert.ok((await shown.locator('[data-issue]').count()) < 80, 'the list draws rows nobody can see');

  const phone = (page.viewportSize()?.width ?? 1200) < 700;
  const first = (await shown.getByRole('link').first().innerText()).trim();
  if (phone) await pick(first, 'Select');
  else {
    await row(first).first().hover();
    await row(first).first().getByRole('checkbox').click();
  }
  await page.getByRole('button', { name: `Select all (${COUNT})` }).click();
  await page.getByText(`${COUNT} selected`).first().waitFor();
  await shot('selected-all');

  await page.getByRole('toolbar', { name: 'Selected issues' }).getByRole('button', { name: 'Status', exact: true }).click();
  await page.getByRole('menuitem', { name: 'In progress' }).click();
  await page.getByText(/Updating [\d,]+ of 620…/).waitFor({ timeout: 20_000 });
  await shot('progress');
  const updated = page.locator('[data-sonner-toast]', { hasText: `Updated ${COUNT} issues` });
  await updated.waitFor({ timeout: 120_000 });
  // The pointer rests on the toast as soon as it shows, as a person's would while reading it: a toast stays four
  // seconds, and the shot and reading 620 issues back from the API below can take longer, which took Undo away.
  await updated.hover();
  await still(page); // the toast slides in over the bar, then sits above it
  await shot('result');

  const mine = (rows) => rows.filter((r) => r.issue.labels.includes(label));
  const after = mine((await list()).rows);
  if (after.length !== COUNT || after.some((r) => r.issue.status !== 'in_progress'))
    throw new Error(`the API shows ${after.filter((r) => r.issue.status === 'in_progress').length} of ${COUNT} changed`);

  // Someone changes one since: Undo keeps it.
  await rpc('mutation', 'issues:update', { issueId: after[7].issue._id, status: 'backlog' });
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.getByText('Undone. 1 later change kept.').waitFor({ timeout: 120_000 });
  await still(page);
  await shot('undone');
  const back = mine((await list()).rows);
  const todo = back.filter((r) => r.issue.status === 'todo').length;
  if (todo !== COUNT - 1) throw new Error(`Undo put back ${todo}, not ${COUNT - 1}`);
  if (back.find((r) => r.issue._id === after[7].issue._id).issue.status !== 'backlog') throw new Error('Undo overwrote a later change');

  await page.reload();
  await settle();
  const again = mine((await list()).rows);
  if (again.filter((r) => r.issue.status === 'todo').length !== COUNT - 1) throw new Error('the result did not survive a reload');

  // An open status lists 1,000 issues at most (OPEN_MAX), so a second run needs these out of the way.
  const ids = again.map((r) => r.issue._id);
  for (let i = 0; i < ids.length; i += 500)
    await rpc('mutation', 'issueBulk:update', { workspaceId: state.ids.workspaceId, issueIds: ids.slice(i, i + 500), status: 'canceled' });
};

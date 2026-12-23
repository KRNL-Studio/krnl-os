// Changing many issues at once (KOB-52). Run with and without --phone:
//   node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/issues/bulk.mjs [--phone]
// It ticks issues the way a person does (a Shift range on desktop, taps on a phone), changes them from the
// bar, undoes that, adds a label, and moves one to another project, checking each against /api.
import { issuesOf } from '../../journeys/issues-list.mjs';

export default async (ctx) => {
  const { page, state, url, settle, shot, rpc } = ctx;
  const { list, at, pick } = issuesOf(ctx);
  const { workspaceId, projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1280) < 500;
  // Fresh issues each run, so the phone run after the desktop one starts clean.
  const run = Date.now().toString(36).slice(-4);
  const made = [];
  const titles = ['Alpha', 'Bravo', 'Charlie', 'Delta'].map((name) => `${name} ${run}`);
  for (const title of titles)
    made.push(await rpc('mutation', 'issues:create', { projectId, title }));
  const { projects } = await rpc('query', 'workspaces:get', { workspaceId });
  const ops =
    projects.find((p) => p.project.name === 'Ops')?.project._id ??
    (await rpc('mutation', 'projects:create', { workspaceId, name: 'Ops' }));
  const issue = async (i) => await rpc('query', 'issues:get', { issueId: made[i].id });
  const until = async (ok, what) => {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
      if (await ok()) return;
      await page.waitForTimeout(200);
    }
    throw new Error(`${what}: not so in /api after 10 s`);
  };
  const three = async (ok) => (await Promise.all([0, 1, 2].map(issue))).every((r) => ok(r.issue));

  await page.goto(url(state.routes.issues));
  await settle();
  const bar = page.getByRole('toolbar', { name: 'Selected issues' });
  const tick = async (i, options) => (await at(titles[i])).getByRole('checkbox', { name: `Select ${made[i].key}` }).click(options);

  // Tick three: a Shift range from the first to the third, or three taps on a phone.
  if (phone) {
    await pick(titles[0], 'Select');
    for (const i of [1, 2]) await tick(i);
  } else {
    await tick(0);
    await tick(2, { modifiers: ['Shift'] });
  }
  await bar.getByText('3 selected').waitFor();
  // The bar fits: on a phone it scrolls within itself, and the page never scrolls sideways.
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  if (sideways > 0) throw new Error(`the page scrolls ${sideways}px sideways with the bar showing`);
  await shot('kob52-issues-ticked');

  // Set their status from the bar, then undo it from the toast.
  await bar.getByRole('button', { name: 'Status', exact: true }).click();
  await page.getByRole('menuitem', { name: 'In progress' }).click();
  await page.getByText('Updated 3 issues').waitFor();
  await until(() => three((i) => i.status === 'in_progress'), 'all three in progress');
  // The toast settles above the bar, so the bar's buttons stay in reach under it.
  await page.waitForFunction(() => {
    const toast = document.querySelector('[data-sonner-toast][data-mounted="true"]');
    const bar = document.querySelector('[data-slot=selection-bar]');
    if (!toast || !bar) return false;
    const gap = bar.getBoundingClientRect().top - toast.getBoundingClientRect().bottom;
    return gap >= 8 && gap < 9;
  });
  await shot('kob52-issues-updated');
  await page.getByRole('button', { name: 'Undo' }).click();
  await page.getByText('Undone.').waitFor();
  await until(() => three((i) => i.status === 'todo'), 'all three back in Todo');

  // Add a label to the three.
  await bar.getByRole('button', { name: 'Labels', exact: true }).click();
  await page.getByLabel('Label', { exact: true }).fill('bulk');
  await page.getByRole('button', { name: 'Add label' }).click();
  await until(() => three((i) => i.labels.includes('bulk')), 'the label on all three');
  // The popover closes once its request returns; until then Escape would close it instead.
  await page.getByLabel('Label', { exact: true }).waitFor({ state: 'detached' });

  // Escape (or Clear selection on a phone) clears the ticks, and the bar goes.
  if (phone) await bar.getByRole('button', { name: 'Clear selection' }).click();
  else await page.keyboard.press('Escape');
  await bar.waitFor({ state: 'detached' });

  // Move the fourth to Ops: it gets a key there, and the old one still finds it.
  if (phone) await page.getByRole('button', { name: 'Cancel selection' }).click();
  if (phone) await pick(titles[3], 'Select');
  else await tick(3);
  await bar.getByRole('button', { name: 'Move', exact: true }).click();
  await page.getByRole('combobox', { name: 'Project to move them to' }).click();
  await page.getByRole('option', { name: 'Ops', exact: true }).click();
  await page.getByRole('button', { name: 'Move them' }).click();
  await page.getByText('Moved 1 issue to Ops').waitFor();
  const moved = await issue(3);
  if (!moved.key.startsWith('OPS-')) throw new Error(`moved issue is ${moved.key}, not in Ops`);
  await shot('kob52-issues-moved');

  // The board ticks its cards the same way.
  if (!phone) {
    await page.getByRole('radio', { name: 'Board', exact: true }).click();
    await list.waitFor({ state: 'detached' });
    await page.getByRole('link', { name: titles[0], exact: true }).hover();
    await page.getByRole('checkbox', { name: `Select ${made[0].key}` }).click();
    await bar.getByText('1 selected').waitFor();
    await shot('kob52-issues-board');
    await page.keyboard.press('Escape');
    await bar.waitFor({ state: 'detached' });
    await page.getByRole('radio', { name: 'List', exact: true }).click();
  }
  console.log(JSON.stringify({ moved: `${made[3].key} is now ${moved.key}` }));
};

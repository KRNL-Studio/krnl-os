// Filters, sort and saved views on the issues list (KOB-20). Run with and without --phone:
//   node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/issues/filters.mjs [--phone]
// It makes its own issues, drives the controls the way a person does, and checks each result against
// /api (the server's own list, the saved views) or the address, never the screen alone.
import assert from 'node:assert/strict';
import { issuesOf } from '../../journeys/issues-list.mjs';

const NOT_DONE = ['backlog', 'todo', 'in_progress', 'in_review'];
const NOT_DONE_WORDS = ['Backlog', 'To do', 'In progress', 'In review'];

export default async (ctx) => {
  const { page, state, url, settle, shot, rpc } = ctx;
  const { list, titles, open, sheet, link } = issuesOf(ctx);
  const { projectId } = state.ids;
  const phone = page.viewportSize().width < 768;
  const press = (locator) => (phone ? locator.tap() : locator.click());

  // Issues to filter. "Label seo, priority high, not done" keeps the first two.
  const seed = [
    ['Fix sitemap', { labels: ['seo'], priority: 2, status: 'todo' }],
    ['Rewrite titles', { labels: ['seo', 'content'], priority: 2, status: 'in_progress' }],
    ['Old redirects', { labels: ['seo'], priority: 2, status: 'done' }],
    ['Alt text', { labels: ['seo'], priority: 3, status: 'todo' }],
    ['Pricing page', { labels: ['content'], priority: 2, status: 'todo', dueDate: '2026-12-01' }],
    ['Zebra stripes', { priority: 4, status: 'todo', dueDate: '2026-11-01' }],
  ];
  // A second run (the phone one) finds them already made.
  const have = new Set((await rpc('query', 'issues:list', { projectId })).rows.map((r) => r.issue.title));
  for (const [title, extra] of seed) if (!have.has(title)) await rpc('mutation', 'issues:create', { projectId, title, ...extra });

  const sorted = (all) => [...all].sort();
  /** Until the list shows these and nothing else; in this order when `inOrder`. */
  const shows = async (want, what, { from = titles, inOrder = false } = {}) => {
    const as = (all) => JSON.stringify(inOrder ? all : sorted(all));
    const deadline = Date.now() + 15_000;
    let got = [];
    while (Date.now() < deadline) {
      got = await from();
      if (as(got) === as(want)) return;
      await page.waitForTimeout(100);
    }
    assert.fail(`${what}: showing ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
  };
  const query = () => new URL(page.url()).searchParams;
  const server = async (filter) => (await rpc('query', 'issues:list', { projectId, filter })).rows.map((r) => r.issue.title);
  const fits = async (what) =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${what}: the page scrolls sideways`);

  const filterButton = page.getByRole('button', { name: /^Filter(,|$)/ });
  const fields = page.getByRole('dialog').filter({ has: page.getByPlaceholder('Filter…') });
  const showDisplay = async () => {
    // A phone keeps Display inside Filter.
    if (phone) await press(filterButton);
    await press(page.getByRole('button', { name: 'Display', exact: true }));
    const display = page.getByRole('dialog', { name: 'Display' });
    await display.waitFor();
    return display;
  };
  const shut = async () => {
    for (const box of [page.getByRole('dialog', { name: 'Display' }), fields])
      if (await box.isVisible()) {
        await page.keyboard.press('Escape');
        await box.waitFor({ state: 'hidden' });
      }
  };
  /** Filter, a field, then its values, in one go. */
  const filter = async (field, values) => {
    await press(filterButton);
    await press(fields.getByRole('option', { name: field }));
    for (const v of values) await press(fields.getByRole('option', { name: v, exact: true }));
    await shut();
  };
  const plain = async () => {
    await page.goto(url(state.routes.issues));
    await settle();
    await link('Pricing page').waitFor();
  };

  // 1. "Label seo, priority high, not done", chosen from Filter.
  await plain();
  const everything = await titles();
  for (const t of ['Fix sitemap', 'Rewrite titles', 'Alt text', 'Pricing page', 'Zebra stripes']) assert.ok(everything.includes(t), `${t} is missing at first`);
  assert.ok(!everything.includes('Old redirects'), 'Done is not folded at first');
  const both = ['Rewrite titles', 'Fix sitemap'];
  await filter('Status', NOT_DONE_WORDS);
  await filter('Priority', ['High']);
  await filter('Label', ['seo']);
  await shows(both, 'the three filters');
  assert.deepEqual(query().getAll('status'), NOT_DONE);
  assert.deepEqual([query().getAll('priority'), query().getAll('label')], [['2'], ['seo']]);
  assert.deepEqual(sorted(await server({ labels: ['seo'], priorities: [2], statuses: NOT_DONE })), sorted(both), 'the server says something else');
  // Most of the statuses read as what is left out.
  const chips = page.locator('[data-slot=filter-chips]');
  await chips.getByRole('group', { name: /^Status is none of .*Done.*Canceled/ }).waitFor();
  assert.equal(await filterButton.getAttribute('aria-label'), 'Filter, 3 set');
  await fits('the filtered list');
  await shot(`filters-1-three${phone ? '-phone' : ''}`);

  // 2. The address holds the view: open an issue over it, close it, go Back, reload.
  const address = page.url();
  await open('Fix sitemap');
  assert.equal(new URL(page.url()).search, new URL(address).search, 'opening an issue dropped the filters');
  await shows(both, 'the list behind the open issue');
  await page.goBack();
  await sheet.waitFor({ state: 'detached' });
  assert.equal(page.url(), address);
  await page.reload();
  await settle();
  await shows(both, 'after a reload');

  // 3. A chip changes its own filter, and goes. Clear takes them all.
  await press(chips.getByRole('button', { name: 'Remove Priority filter' }));
  await shows([...both, 'Alt text'], 'without the priority');
  await press(chips.getByRole('button', { name: 'Clear', exact: true }));
  await shows(everything, 'Clear');

  // 4. Done is folded unless a filter asks for it, and then the server finds the old ones too.
  await filter('Status', ['Done']);
  await filter('Label', ['seo']);
  await shows(['Old redirects'], 'Done with seo');
  assert.deepEqual(await server({ labels: ['seo'], statuses: ['done'] }), ['Old redirects']);
  await press(chips.getByRole('button', { name: 'Clear', exact: true }));

  // 5. Sort by title, both ways, inside each status.
  const todo = async () => (await list.getByRole('region', { name: 'To do', exact: true }).locator('[data-issue] a').allInnerTexts()).map((t) => t.trim());
  await shows(everything, 'Clear again');
  const az = [...(await todo())].sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
  let display = await showDisplay();
  await press(display.getByRole('combobox', { name: 'Order by' }));
  await press(page.getByRole('option', { name: 'Title', exact: true }));
  await display.getByRole('combobox', { name: 'Order direction' }).waitFor();
  await shows(az, 'A to Z', { from: todo, inOrder: true });
  await press(display.getByRole('combobox', { name: 'Order direction' }));
  await press(page.getByRole('option', { name: 'Z to A', exact: true }));
  await shows([...az].reverse(), 'Z to A', { from: todo, inOrder: true });
  assert.deepEqual([query().get('sort'), query().get('dir')], ['title', 'desc']);
  await shot(`filters-2-sorted${phone ? '-phone' : ''}`);
  await shut();

  // 6. J and K walk the list as it is filtered and sorted, and Enter opens the one the keyboard is on.
  if (!phone) {
    await filter('Priority', ['High']);
    await page.waitForFunction(() => ![...document.querySelectorAll('[data-issue] a')].some((a) => a.textContent === 'Zebra stripes'));
    const walk = await titles();
    assert.ok(walk.length >= 3, `High only: ${JSON.stringify(walk)}`);
    const on = (i, what) =>
      page
        .waitForFunction((t) => document.activeElement?.closest('[data-issue]') && document.activeElement.textContent.trim() === t, walk[i], { timeout: 5000 })
        .catch(() => assert.fail(`${what}: the keyboard is not on ${walk[i]}`));
    await page.mouse.move(2, 2);
    await page.evaluate(() => document.activeElement?.blur?.());
    await page.keyboard.press('j');
    await on(0, 'the first J');
    await page.keyboard.press('j');
    await page.keyboard.press('j');
    await on(2, 'two more');
    await page.keyboard.press('k');
    await on(1, 'K');
    await page.keyboard.press('Enter');
    await sheet.getByRole('heading', { level: 1, name: walk[1], exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await on(1, 'back from the issue');
    await shot('filters-3-keyboard');
  }

  // 7. Saved views: keep the filters and a sort, reload, and open the view again.
  await page.goto(`${url(state.routes.issues)}?${new URLSearchParams([...NOT_DONE.map((s) => ['status', s]), ['priority', '2'], ['label', 'seo'], ['sort', 'priority']])}`);
  await settle();
  await shows(both, 'the three filters from a link');
  const views = () => rpc('query', 'issueViews:list', { projectId });
  for (const v of await views()) await rpc('mutation', 'issueViews:remove', { viewId: v._id });
  display = await showDisplay();
  await display.getByLabel('Name for the view').fill('SEO high, open');
  await press(display.getByRole('button', { name: 'Save', exact: true }));
  const named = display.getByRole('button', { name: 'SEO high, open', exact: true });
  await named.waitFor();
  const [saved] = await views();
  assert.deepEqual(
    [saved.name, saved.view.labels, saved.view.priorities, saved.view.statuses, saved.view.sort],
    ['SEO high, open', ['seo'], [2], NOT_DONE, { by: 'priority', dir: 'desc' }],
  );
  await fits('saved views');
  await shot(`filters-4-saved${phone ? '-phone' : ''}`);
  await plain();
  assert.equal(query().toString(), '');
  await shows(everything, 'the plain list');
  display = await showDisplay();
  await press(named);
  await shows(both, 'the saved view');
  assert.deepEqual([query().getAll('label'), query().get('sort')], [['seo'], 'priority']);

  // 8. Rename it, then delete it.
  if (!(await display.isVisible())) display = await showDisplay();
  const more = async (name, item) => {
    await press(display.getByRole('button', { name: `More actions for ${name}` }));
    await press(page.getByRole('menuitem', { name: item, exact: true }));
  };
  await more('SEO high, open', 'Rename');
  const field = display.getByLabel('New name for SEO high, open');
  await field.fill('SEO urgent work');
  await field.press('Enter');
  await display.getByRole('button', { name: 'SEO urgent work', exact: true }).waitFor();
  assert.deepEqual((await views()).map((v) => v.name), ['SEO urgent work']);
  await more('SEO urgent work', 'Delete');
  await display.getByRole('button', { name: 'SEO urgent work', exact: true }).waitFor({ state: 'detached' });
  assert.deepEqual(await views(), []);
};

// Filters, sort and saved views on the issues list (KOB-20). Run with and without --phone:
//   node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/features/issues/filters.mjs [--phone]
// It makes its own issues, drives the controls the way a person does, and checks each result against
// /api (the server's own list, the saved views) or the address, never the screen alone.
const STATUS_NOT_DONE = ['backlog', 'todo', 'in_progress', 'in_review'];

export default async ({ page, state, url, settle, shot, rpc }) => {
  const { projectId } = state.ids;
  const touch = await page.evaluate(() => matchMedia('(pointer: coarse)').matches);
  const fails = [];
  const check = (ok, what) => {
    if (!ok) fails.push(what);
  };
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

  // Issues to filter. The first four are the ones "label seo, priority high, not done" must leave out or keep.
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
  for (const [title, extra] of seed) {
    if (!have.has(title)) await rpc('mutation', 'issues:create', { projectId, title, ...extra });
  }

  const issues = page.getByRole('region', { name: 'Issues' });
  const titles = async () => (await issues.locator('.issue-title, .phone-list-title').allInnerTexts()).map((t) => t.trim());
  const sorted = (list) => [...list].sort();
  const waitTitles = async (want, what) => {
    const deadline = Date.now() + 15_000;
    let got = [];
    while (Date.now() < deadline) {
      got = await titles();
      if (same(sorted(got), sorted(want))) return got;
      await page.waitForTimeout(150);
    }
    check(false, `${what}: showing ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
    return got;
  };
  const waitOrder = async (read, want, what) => {
    const deadline = Date.now() + 15_000;
    let got = [];
    while (Date.now() < deadline) {
      got = await read();
      if (same(got, want)) return got;
      await page.waitForTimeout(150);
    }
    check(false, `${what}: ${JSON.stringify(got)}, wanted ${JSON.stringify(want)}`);
    return got;
  };
  const query = () => new URL(page.url()).searchParams;
  const serverTitles = async (filter) =>
    (await rpc('query', 'issues:list', { projectId, filter })).rows.map((r) => r.issue.title);

  const open = async () => {
    await page.goto(url(state.routes.issues));
    await settle();
    await page.getByText('Pricing page').first().waitFor({ timeout: 20_000 });
  };
  const bar = page.locator('.issue-filters');
  const press = (locator) => (touch ? locator.tap() : locator.click());
  const menu = async (name, item) => {
    await bar.getByRole('button', { name }).click();
    await page.getByRole('menuitemcheckbox', { name: item }).click();
    await page.keyboard.press('Escape');
  };
  const sheet = page.getByRole('dialog', { name: 'Filter and sort' });
  const openSheet = async () => {
    await press(bar.getByRole('button', { name: /^Filter(,|$)/ }));
    await sheet.waitFor();
  };
  const closeSheet = async () => {
    await page.keyboard.press('Escape');
    await sheet.waitFor({ state: 'hidden' });
  };
  const noSideScroll = async (what) =>
    check(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), `${what}: the page scrolls sideways`);

  await open();
  const everything = await titles();
  for (const t of ['Fix sitemap', 'Rewrite titles', 'Alt text', 'Pricing page', 'Zebra stripes'])
    check(everything.includes(t), `${t} shows at first`);
  check(!everything.includes('Old redirects'), 'the done issue is folded at first');

  const COMBINED = ['Fix sitemap', 'Rewrite titles'];
  if (!touch) {
    // 1. "Label seo, priority high, not done", chosen from the three menus.
    check(await bar.getByRole('button', { name: /^Sort/ }).isVisible(), 'a wide screen shows the Sort menu');
    await menu(/^Status/, /^Not done$/);
    await menu(/^Priority/, /^High$/);
    await menu(/^Label/, /^seo\b/);
    await waitTitles(COMBINED, 'the combined filter');
    const q = query();
    check(same(q.getAll('status'), STATUS_NOT_DONE), `status in the address: ${q.getAll('status')}`);
    check(same(q.getAll('priority'), ['2']) && same(q.getAll('label'), ['seo']), `address: ${q}`);
    check(same(sorted(await serverTitles({ labels: ['seo'], priorities: [2], statuses: STATUS_NOT_DONE })), sorted(COMBINED)), 'the server list agrees');
    await bar.getByRole('button', { name: /^Status/ }).click();
    check((await page.getByRole('menuitemcheckbox', { name: /^Not done$/ }).getAttribute('aria-checked')) === 'true', 'Not done shows as chosen');
    await shot('filters-1b-status-menu');
    await page.keyboard.press('Escape');
    await page.getByRole('menu').waitFor({ state: 'hidden' });
    await shot('filters-1-combined');

    // 2. The address holds the view: open an issue, go Back, then reload.
    const combinedAddress = page.url();
    // Exactly: the row's priority, status and assignee buttons name the issue too.
    await issues.getByRole('button', { name: 'Fix sitemap', exact: true }).click();
    await page.waitForURL(/\/issues\/[^?]+$/);
    await settle();
    await page.goBack();
    await settle();
    await waitTitles(COMBINED, 'after Back');
    check(page.url() === combinedAddress, `Back returned to ${page.url()}`);
    await page.reload();
    await settle();
    await waitTitles(COMBINED, 'after a reload');

    // 3. Done and Canceled are folded unless the status filter asks for them, and the server finds them.
    await bar.getByRole('button', { name: /^Clear/ }).click();
    await waitTitles(everything, 'Clear');
    await menu(/^Status/, /^Done$/);
    await menu(/^Label/, /^seo\b/);
    await waitTitles(['Old redirects'], 'Done filtered by seo');
    check(same(await serverTitles({ labels: ['seo'], statuses: ['done'] }), ['Old redirects']), 'the server finds the done seo issue');
    check(await issues.getByRole('region', { name: 'Done', exact: true }).getByRole('button', { name: 'Old redirects', exact: true }).isVisible(), 'the Done group is open');
    await shot('filters-1c-done');
    await bar.getByRole('button', { name: /^Clear/ }).click();
    await waitTitles(everything, 'Clear again');

    // 4. Sort. Title Z to A, then A to Z; the Todo group is read in the order shown.
    const todo = async () =>
      (await issues.getByRole('region', { name: 'Todo', exact: true }).locator('.issue-title').allInnerTexts()).map((t) => t.trim());
    const cmp = (a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' });
    const members = await todo();
    await bar.getByRole('button', { name: /^Sort/ }).click();
    await page.getByRole('menuitemradio', { name: 'Title' }).click();
    await page.getByRole('menuitemradio', { name: 'Z to A' }).click();
    await page.keyboard.press('Escape');
    await waitOrder(todo, [...members].sort((a, b) => cmp(b, a)), 'Z to A');
    check(query().get('sort') === 'title' && query().get('dir') === 'desc', `sort in the address: ${query()}`);
    await bar.getByRole('button', { name: /^Sort/ }).click();
    await page.getByRole('menuitemradio', { name: 'A to Z' }).click();
    await page.keyboard.press('Escape');
    await waitOrder(todo, [...members].sort(cmp), 'A to Z');
    check(query().get('sort') === 'title' && !query().has('dir'), `sort in the address: ${query()}`);
    await shot('filters-2-sorted');

    // 5. J and K walk the filtered, sorted list, whatever the focus was on. Enter opens the one under the cursor.
    await menu(/^Priority/, /^High$/);
    await page.mouse.move(2, 2);
    for (const end = Date.now() + 15_000; Date.now() < end && (await titles()).includes('Zebra stripes'); ) await page.waitForTimeout(150);
    const walked = await titles();
    check(walked.length >= 3 && !walked.includes('Zebra stripes') && !walked.includes('Alt text'), `High only: ${JSON.stringify(walked)}`);
    const cursor = async () => (await issues.locator('.issue-row.bg-accent').first().getAttribute('aria-label')) ?? '';
    const at = async (i, what) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline && !(await cursor()).endsWith(walked[i])) await page.waitForTimeout(100);
      check((await cursor()).endsWith(walked[i]), `${what}: the cursor is on ${await cursor()}, wanted ${walked[i]}`);
    };
    await at(0, 'at first');
    await page.keyboard.press('j');
    await at(1, 'after J');
    await page.keyboard.press('j');
    await at(2, 'after J again');
    await page.keyboard.press('k');
    await at(1, 'after K');
    await page.evaluate(() => document.activeElement instanceof HTMLElement && document.activeElement.blur());
    await page.keyboard.press('Enter');
    await page.waitForURL(/\/issues\/[^?]+$/);
    await settle();
    await page.goBack();
    await settle();
    check(query().get('sort') === 'title' && same(query().getAll('priority'), ['2']), `Back after Enter: ${query()}`);
    await shot('filters-3-keyboard');
  } else {
    // 1. A phone shows one Filter button; the menus are in its sheet.
    check(await bar.getByRole('button', { name: /^Filter(,|$)/ }).isVisible(), 'a phone shows the Filter button');
    check(!(await bar.getByRole('button', { name: /^Status/ }).count()), 'a phone does not show the Status menu in the row');
    await noSideScroll('the issues list');
    await shot('filters-phone-1-row');
    await openSheet();
    const show = sheet.getByRole('button', { name: /^Show \d+ issues?$/ });
    // The sheet slides up; measure once it has stopped.
    const stable = async (locator) => {
      let before = JSON.stringify(await locator.boundingBox());
      for (let i = 0; i < 20; i++) {
        await page.waitForTimeout(100);
        const now = JSON.stringify(await locator.boundingBox());
        if (now === before) return JSON.parse(now);
        before = now;
      }
      return JSON.parse(before);
    };
    const inView = (box) => !!box && box.y >= 0 && box.y + box.height <= page.viewportSize().height;
    check(inView(await stable(show)), 'the Show button is in view without scrolling');
    check(inView(await stable(sheet.getByRole('button', { name: 'Clear', exact: true }))), 'the Clear button is in view without scrolling');
    await press(sheet.getByRole('checkbox', { name: /^Not done$/ }));
    await press(sheet.getByRole('checkbox', { name: /^High$/ }));
    await press(sheet.getByRole('checkbox', { name: /^seo\b/ }));
    await shot('filters-phone-2-sheet');
    check((await show.innerText()).includes('2 issues'), 'the sheet says it will show 2 issues');
    await noSideScroll('the sheet');
    await closeSheet();
    await waitTitles(COMBINED, 'the combined filter on a phone');
    const q = query();
    check(same(q.getAll('status'), STATUS_NOT_DONE) && same(q.getAll('priority'), ['2']) && same(q.getAll('label'), ['seo']), `address: ${q}`);
    check(same(sorted(await serverTitles({ labels: ['seo'], priorities: [2], statuses: STATUS_NOT_DONE })), sorted(COMBINED)), 'the server list agrees');
    check((await bar.getByRole('button', { name: /^Filter/ }).innerText()).includes('3'), 'the Filter button counts three kinds of filter');
    await shot('filters-phone-3-filtered');
    // Sort, from the sheet.
    await openSheet();
    // The system Select: open it, then pick the option.
    await sheet.getByRole('combobox', { name: 'Sort by' }).click();
    await page.getByRole('option', { name: 'Title', exact: true }).click();
    await sheet.getByRole('combobox', { name: 'Sort order' }).click();
    await page.getByRole('option', { name: 'Z to A', exact: true }).click();
    check(query().get('sort') === 'title' && query().get('dir') === 'desc', `sort in the address: ${query()}`);
    await closeSheet();
  }

  // 6. Saved views: keep the combined filter and a sort, reload, and open it again.
  const fresh = `${url(state.routes.issues)}?${new URLSearchParams([
    ...STATUS_NOT_DONE.map((s) => ['status', s]),
    ['priority', '2'],
    ['label', 'seo'],
    ['sort', 'priority'],
  ])}`;
  await page.goto(fresh);
  await settle();
  await waitTitles(COMBINED, 'the combined filter from a link');
  const views = async () => rpc('query', 'issueViews:list', { projectId });
  check((await views()).length === 0, 'no saved views at first');
  if (touch) await openSheet();
  else await bar.getByRole('button', { name: /^Views/ }).click();
  const panel = touch ? sheet : page.getByRole('dialog').filter({ has: page.getByLabel('Name for the view') });
  await panel.getByLabel('Name for the view').fill('SEO high, open');
  await press(panel.getByRole('button', { name: 'Save', exact: true }));
  await panel.getByRole('button', { name: 'SEO high, open', exact: true }).waitFor();
  const saved = await views();
  check(saved.length === 1 && saved[0].name === 'SEO high, open', `saved: ${JSON.stringify(saved)}`);
  check(
    same(saved[0].view.labels, ['seo']) && same(saved[0].view.priorities, [2]) && same(saved[0].view.statuses, STATUS_NOT_DONE) && same(saved[0].view.sort, { by: 'priority', dir: 'desc' }),
    `the stored view: ${JSON.stringify(saved[0]?.view)}`,
  );
  await shot(touch ? 'filters-phone-4-saved' : 'filters-4-saved');
  await page.keyboard.press('Escape');
  if (touch && (await sheet.count())) await sheet.waitFor({ state: 'hidden' });

  // Reload on the plain list, then open the view from the menu.
  await open();
  check(query().toString() === '', 'the plain list has no filters in its address');
  await waitTitles(everything, 'the plain list after a reload');
  if (touch) await openSheet();
  else await bar.getByRole('button', { name: /^Views/ }).click();
  await press(panel.getByRole('button', { name: 'SEO high, open', exact: true }));
  if (touch) await closeSheet();
  await waitTitles(COMBINED, 'the saved view, reopened');
  check(same(query().getAll('label'), ['seo']) && query().get('sort') === 'priority', `address after opening the view: ${query()}`);
  check((await bar.getByRole('button', { name: touch ? /^Filter/ : /^Views/ }).innerText()).length > 0, 'the control is there');
  await shot(touch ? 'filters-phone-5-reopened' : 'filters-5-reopened');

  // 7. Rename and delete.
  if (touch) await openSheet();
  else await bar.getByRole('button', { name: /^Views/ }).click();
  await press(panel.getByRole('button', { name: 'Rename SEO high, open', exact: true }));
  const rename = panel.getByLabel('New name for SEO high, open');
  await rename.fill('SEO urgent work');
  await rename.press('Enter');
  await panel.getByRole('button', { name: 'SEO urgent work', exact: true }).waitFor();
  check(same((await views()).map((v) => v.name), ['SEO urgent work']), 'renamed on the server');
  await press(panel.getByRole('button', { name: 'Delete SEO urgent work', exact: true }));
  await press(panel.getByRole('button', { name: 'Delete', exact: true }));
  await panel.getByText('No saved views yet').waitFor();
  check((await views()).length === 0, 'deleted on the server');
  await shot(touch ? 'filters-phone-6-deleted' : 'filters-6-deleted');

  if (fails.length) throw new Error(fails.join(' | '));
};

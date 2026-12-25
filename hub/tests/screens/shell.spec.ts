import { expect, settle, shot, test } from './app';

test('the sidebar opens each main screen', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.inbox));
  await settle(page);
  const sidebar = page.getByRole('navigation', { name: 'Workspace navigation' });
  for (const [link, heading] of [
    ['Issues', 'My issues'],
    ['Docs', 'Docs'],
    ['Your AIs', 'Your AIs'],
  ] as const) {
    await sidebar.getByRole('link', { name: new RegExp(`^${link}\\b`) }).click();
    await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
  }
  // The Inbox's heading is whatever is open in it, so its place in the sidebar says it is there.
  const inbox = sidebar.getByRole('link', { name: /^Inbox\b/ });
  await inbox.click();
  await expect(inbox).toHaveAttribute('aria-current', 'page');
  await expect(page.getByRole('main').getByRole('heading', { level: 1 })).toBeVisible();
  // The projects sit below the main links, and Settings under Find. The account menu has it too.
  const settings = sidebar.getByRole('link', { name: 'Settings', exact: true });
  await settings.click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  await expect(settings).toHaveAttribute('aria-current', 'page');
  await sidebar.getByRole('link', { name: 'Launch', exact: true }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Launch', exact: true })).toBeVisible();
  await sidebar.getByRole('button', { name: /: account and settings$/ }).click();
  await page.getByRole('menuitem', { name: /^Settings/ }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  await shot(page, testInfo, 'settings');
});

for (const [layout, words] of [['rail', '.rail span.rail-word'], ['path', '.path-bar .truncate']] as const)
  test(`every word of the navigation has room for the tail of a y in the ${layout} layout, and one size on every page`, async ({ app }, testInfo) => {
    const { page, rpc } = await app.newcomer();
    const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Gypsy Quay' });
    await page.addInitScript((id) => localStorage.setItem('atlas.layout', id), layout);
    await page.goto(app.url(`/w/${workspaceId}/today`));
    await settle(page);
    await expect(page.locator('html')).toHaveAttribute('data-layout', layout);
    // The page can still be empty here, and then it has no word to cut.
    await expect(page.locator(words).nth(1)).toBeAttached();
    // A word cuts off what passes its own line, so letters taller than that line lose their tails.
    const cut = await page.locator(words).evaluateAll((all) => all.filter((word) => word.scrollHeight > word.clientHeight).map((word) => word.textContent));
    expect(cut).toEqual([]);
    await shot(page, testInfo, `navigation-${layout}`);
    // The larger sizes of Settings are its page's. They reached the words here, which grew as it opened and were cut off.
    const sizes = () => page.locator(words).evaluateAll((all) => [...new Set(all.map((word) => getComputedStyle(word).fontSize))].sort());
    const before = await sizes();
    await page.goto(app.url(`/w/${workspaceId}/settings`));
    await settle(page);
    await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible();
    await expect(page.locator(words).nth(1)).toBeAttached();
    expect(await sizes()).toEqual(before);
  });

test('the project cover tabs open issues, chat and Docs, which holds the canvases too', async ({ page, app }, testInfo) => {
  // A project of its own: the other tests fill Launch, and its own pages lie further down each time.
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: 'Harvest' });
  await app.rpc('mutation', 'issues:create', { projectId, title: 'Order the crates' });
  await app.rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Harvest plan' });
  await app.rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Harvest map' });
  await page.goto(app.url(`/w/${workspaceId}/p/${projectId}`));
  await settle(page);
  await expect(page.getByRole('heading', { level: 2, name: 'Open work' })).toBeVisible();
  await shot(page, testInfo, 'project');
  const openSection = async (name: string) => {
    await page.getByRole('navigation', { name: 'Harvest pages' }).getByRole('link', { name, exact: true }).click();
  };
  await openSection('Issues');
  await expect(page.getByRole('group', { name: 'Issues' }).getByRole('listitem').filter({ hasText: 'Order the crates' })).toBeVisible();
  // The Chat tab opens the project's own chat, whose box is named after the project.
  await openSection('Chat');
  await expect(page.getByRole('textbox', { name: 'Message Harvest' })).toBeVisible();
  await openSection('Docs');
  await expect(page.getByRole('link', { name: 'Harvest plan' }).first()).toBeVisible();
  await expect(page.getByRole('main').getByRole('link', { name: 'Harvest map' })).toBeVisible();
});

test('what is typed before the window of Command K has loaded is in its field, and starts nothing on the page', async ({ page, app }) => {
  // A slow network: the window's code comes when the test says so.
  let come = () => {};
  const held = new Promise<void>((go) => (come = go));
  await page.route(/\/Find(-[\w-]+\.js|\.tsx)/, async (route) => {
    await held;
    await route.continue();
  });
  await page.goto(app.url(app.routes.project));
  const name = page.getByRole('heading', { level: 1, name: 'Launch', exact: true });
  await expect(name).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('textbox', { name: 'Find or do anything' })).toBeFocused();
  // On the page, N makes a doc and C an issue.
  await page.keyboard.type('new c');
  // A key pressed the moment the window comes has its field to go to, not the page.
  // The page listens before the window may come: the other way round, the field it listens to is the window's own.
  const next = await page.evaluateHandle(() => ({
    role: new Promise((then) =>
      document.activeElement!.addEventListener('blur', () => {
        const { port1, port2 } = new MessageChannel();
        port1.onmessage = () => then(document.activeElement?.role);
        port2.postMessage(null);
      }),
    ),
  }));
  come();
  expect(await next.evaluate((it) => it.role)).toBe('combobox');
  const find = page.getByRole('dialog').getByRole('combobox');
  await expect(find).toHaveValue('new c');
  await expect(find).toBeFocused();
  await page.keyboard.type('h');
  await expect(find).toHaveValue('new ch');
  // The page stands where it was behind the window.
  await page.keyboard.press('Escape');
  await expect(name).toBeVisible();
  await expect(find).toBeHidden();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(find).toHaveValue('');
});

test('a place found by typing opens with the keys in it, and no sidebar over it', async ({ page, app }) => {
  await page.goto(app.url(app.routes.inbox));
  const sidebar = page.getByRole('navigation', { name: 'Workspace navigation' });
  await sidebar.getByRole('link', { name: 'Docs', exact: true }).click();
  await page.keyboard.press('ControlOrMeta+k');
  const find = page.getByRole('dialog').getByRole('combobox');
  await find.fill('your ais');
  await expect(page.getByRole('option', { name: /^Your AIs/ }).first()).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/agents$/);
  await expect(find).toBeHidden();
  await expect(sidebar).not.toHaveAttribute('data-open');
  expect(await page.evaluate(() => document.activeElement?.id)).toBe('main-content');
});

for (const place of ['project', 'issues'] as const)
  test(`what is typed before the window of a new issue has loaded is its title, on the ${place} page`, async ({ page, app }) => {
    let come = () => {};
    const held = new Promise<void>((go) => (come = go));
    await page.route(/\/NewIssue(-[\w-]+\.js|\.tsx)/, async (route) => {
      await held;
      await route.continue();
    });
    await page.goto(app.url(app.routes[place]));
    await expect(place === 'issues' ? page.locator('[data-issue]').first() : page.getByRole('heading', { level: 1, name: 'Launch', exact: true })).toBeVisible();
    await page.keyboard.press('c');
    await expect(page.getByRole('textbox', { name: 'Issue title' })).toBeFocused();
    // On the page, N makes a doc, and on the list J, X and S act on a row.
    await page.keyboard.type('Next: six jugs');
    const at = page.url();
    come();
    const title = page.getByRole('dialog').getByPlaceholder('Issue title');
    await expect(title).toHaveValue('Next: six jugs');
    await expect(title).toBeFocused();
    await page.keyboard.type(' too');
    await expect(title).toHaveValue('Next: six jugs too');
    expect(page.url()).toBe(at);
    await expect(page.locator('[data-ticked]')).toHaveCount(0);
  });

test.describe('a phone on its side', () => {
  test.use({ hasTouch: true, viewport: { width: 844, height: 390 } });
  test('has the whole name of a project clear of its tabs, and Today beside its print', async ({ page, app }) => {
    await page.goto(app.url(app.routes.project));
    const name = (await page.locator('.cover-name').boundingBox())!;
    const tabs = (await page.getByRole('navigation', { name: /pages$/ }).boundingBox())!;
    expect(name.y).toBeGreaterThanOrEqual(0);
    expect(name.y + name.height <= tabs.y || name.x + name.width <= tabs.x).toBe(true);
    await page.goto(app.url(app.routes.inbox.replace(/inbox$/, 'today')));
    await settle(page);
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    const day = (await page.getByRole('slider', { name: /^Look back/ }).boundingBox())!;
    const words = (await page.getByRole('heading', { level: 1 }).boundingBox())!;
    expect(words.y + words.height).toBeLessThanOrEqual(day.y);
    expect(words.height).toBeLessThan(160);
  });
});

test('the top of the sidebar opens the workspace menu: this one, then each of the others and what it is', async ({ app }, testInfo) => {
  const { page, rpc } = await app.newcomer();
  const other = await app.newcomer();
  const join = async (from: typeof rpc, to: typeof rpc, workspaceId: string) => {
    const { display } = await from('mutation', 'rooms:createCode', { workspaceId });
    await to('mutation', 'rooms:enter', { code: display });
  };
  // Made in the order that they should not be listed in.
  const client = await other.rpc('mutation', 'workspaces:create', { name: 'Client' });
  await join(other.rpc, rpc, client);
  const guest = (await other.rpc('query', 'members:list', { workspaceId: client })).find((m: { member: { role: string } }) => m.member.role !== 'owner');
  await other.rpc('mutation', 'members:setRole', { memberId: guest.member._id, role: 'guest' });
  const press = await rpc('mutation', 'workspaces:create', { name: 'Press' });
  await join(rpc, other.rpc, press);
  const home = await rpc('mutation', 'workspaces:create', { name: 'Home' });
  const kinds = [/^Home Personal$/, 'Invite people', /^Press Team$/, /^Client Shared with you$/, 'Add…'];

  await page.goto(app.url(`/w/${home}/inbox`));
  const top = page.getByRole('button', { name: 'Workspace: Home. Switch workspace' });
  const menu = page.getByRole('menu');
  const shown = async () => {
    await expect(menu).toBeVisible();
    const rows = menu.getByRole('menuitem').or(menu.getByRole('menuitemradio'));
    await expect(rows).toHaveCount(kinds.length);
    for (const [i, name] of kinds.entries()) await expect(rows.nth(i)).toHaveAccessibleName(name);
    await expect(menu.getByRole('group', { name: 'Switch to' }).getByRole('menuitem')).toHaveCount(2);
    await expect(page.locator('.rail')).toHaveAttribute('data-open', 'true');
    // Both start at the same edge, and neither the mark nor the name has moved.
    expect(Math.abs((await menu.boundingBox())!.x - (await top.boundingBox())!.x)).toBeLessThanOrEqual(1);
  };
  await expect(top).toBeVisible();
  const mark = (await top.locator('svg').first().boundingBox())!;
  await top.focus();
  for (const key of ['Enter', 'Space', 'ArrowDown']) {
    await page.keyboard.press(key);
    await shown();
    expect((await top.locator('svg').first().boundingBox())!).toEqual(mark);
    await page.keyboard.press('Escape');
    await expect(menu).toBeHidden();
    await expect(top).toBeFocused();
  }
  // By hand: on the name itself, once the sidebar has opened under the pointer.
  await page.mouse.move(700, 400);
  await top.hover();
  await top.getByText('Home', { exact: true }).click();
  await shown();
  await shot(page, testInfo, 'workspace-menu');
  // The ways to get another are under Add…, by hand or by key.
  await menu.getByRole('menuitem', { name: 'Add…' }).press('ArrowRight');
  await expect(menu.getByRole('menuitem', { name: 'Create a workspace' })).toBeFocused();
  await expect(menu.getByRole('menuitem', { name: 'Join with a code' })).toBeVisible();
  await shot(page, testInfo, 'workspace-menu-add');
  await page.keyboard.press('ArrowLeft');
  await expect(menu.getByRole('menuitem', { name: 'Join with a code' })).toBeHidden();
  await menu.getByRole('menuitem', { name: kinds[2] }).click();
  await expect(page).toHaveURL(new RegExp(`/w/${press}/`));

  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(app.url(`/w/${press}/projects`));
  await page.getByRole('button', { name: 'Workspace: Press. Switch workspace' }).click();
  await expect(menu.getByRole('menuitemradio', { name: 'Press Team' })).toBeChecked();
  await expect(menu.getByRole('group', { name: 'Switch to' }).getByRole('menuitem')).toHaveText([/Home Personal$/, /Client Shared with you$/]);
  await shot(page, testInfo, 'workspace-menu-phone');
  await menu.getByRole('menuitem', { name: 'Add…' }).click();
  await menu.getByRole('menuitem', { name: 'Join with a code' }).click();
  await expect(page).toHaveURL(/\/join$/);
});

test('a short window keeps every row of the sidebar in it, with the projects of three spaces', async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const ids = [];
  for (const name of ['Harbour', 'Orchard', 'Studio']) {
    const workspaceId = await rpc('mutation', 'workspaces:create', { name });
    for (const project of ['Film', 'Website']) await rpc('mutation', 'projects:create', { workspaceId, name: project });
    ids.push(workspaceId);
  }
  const sidebar = page.getByRole('navigation', { name: 'Workspace navigation' });
  await page.goto(app.url(`/w/${ids[0]}/inbox`));
  await expect(sidebar.getByRole('group', { name: 'Orchard' })).toBeVisible();
  // The page hears of its new size a moment after the window has it.
  const resize = async (height: number) => {
    await page.setViewportSize({ width: 1280, height });
    await expect.poll(async () => { const { y, height: tall } = (await sidebar.boundingBox())!; return y + tall; }).toBe(height);
  };
  // A laptop of 768 lines leaves the page about 650.
  for (const height of [640, 700, 760, 820]) {
    await resize(height);
    const last = (await sidebar.getByRole('button', { name: 'New project' }).boundingBox())!;
    const find = (await sidebar.getByRole('button', { name: 'Find' }).boundingBox())!;
    const line = (await sidebar.getByRole('separator').last().boundingBox())!;
    expect(last.y + last.height, `${height} lines`).toBeLessThanOrEqual(line.y);
    expect(line.y + line.height).toBeLessThan(find.y);
    expect(last.height).toBeGreaterThanOrEqual(36);
  }
  // With room to spare a row is as tall as it ever was, and the line over Find is as far from it as the first line is from the projects.
  await resize(900);
  const [first, second] = await Promise.all([0, 1].map(async (i) => (await sidebar.getByRole('separator').nth(i).boundingBox())!));
  const film = (await sidebar.getByRole('link', { name: 'Film' }).first().boundingBox())!;
  const find = (await sidebar.getByRole('button', { name: 'Find' }).boundingBox())!;
  expect([second.x, second.width]).toEqual([first.x, first.width]);
  expect(find.y - second.y).toBeCloseTo(film.y - first.y, 0);
  expect(find.height).toBe(44);
});

test('nothing in a page is drawn over the open sidebar', async ({ page, app }, testInfo) => {
  // What is on top that is not the sidebar, at points all over the place where it stands open.
  const over = () =>
    page.evaluate(() => {
      const seen = new Set<string>();
      for (let x = 8; x < 236; x += 12)
        for (let y = 8; y < innerHeight - 8; y += 12) {
          const el = document.elementFromPoint(x, y);
          if (!el?.closest('.rail')) seen.add(el ? `${el.tagName}.${el.getAttribute('class')}` : 'nothing');
        }
      return [...seen];
    });
  await page.goto(app.url(app.routes.history));
  await settle(page);
  await expect(page.getByRole('list', { name: 'Changes per day' })).toBeVisible();
  await page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('button', { name: 'Find' }).hover();
  await expect(page.locator('.rail')).toHaveAttribute('data-over', 'true');
  await expect.poll(over).toEqual([]);
  // The workspace's name, the links and the projects start on one line.
  const starts = await page.locator('.rail span.rail-word:visible').evaluateAll((all) => all.map((word) => word.getBoundingClientRect().x));
  expect(starts.length).toBeGreaterThan(8);
  expect(Math.max(...starts) - Math.min(...starts)).toBeLessThanOrEqual(1);
  await shot(page, testInfo, 'sidebar-over-history');

  // The month's days count up to 31, so the page above only shows the fault late in a month. A layer higher than any we use always does.
  await page.evaluate(() => {
    const high = document.createElement('div');
    high.style.cssText = 'position:fixed;inset:0;z-index:999';
    document.querySelector('main')!.append(high);
  });
  expect(await over()).toEqual([]);
});

test('the sidebar opens for a pointer that moves onto it and for Tab, and not because Find closed', async ({ page, app }) => {
  const rail = page.locator('.rail');
  const find = page.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('button', { name: 'Find' });
  // The pointer rests on the sidebar while the page loads, which opens nothing, and then moves a little.
  await page.mouse.move(30, 300);
  await page.goto(app.url(app.routes.inbox));
  await settle(page);
  await expect(find).toBeVisible();
  await expect(rail).not.toHaveAttribute('data-over');
  await find.hover();
  await expect(rail).toHaveAttribute('data-over', 'true');
  await page.mouse.move(700, 400);
  await expect(rail).not.toHaveAttribute('data-over');

  // Escape gives the focus back to the row, and the sidebar stays as it was.
  await find.focus();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('dialog').getByRole('combobox')).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(find).toBeFocused();
  await expect(rail).not.toHaveAttribute('data-over');
  // Tab moves along the rows, and then their words show.
  await page.keyboard.press('Tab');
  await expect(rail).toHaveAttribute('data-over', 'true');
  await page.keyboard.press('Escape');
  await expect(rail).not.toHaveAttribute('data-over');
});

test('the browser tab says which page it is on, and what is open there', async ({ page, app }) => {
  const { routes, ids } = app;
  for (const [route, name] of [
    [routes.inbox, 'Inbox · KRNL OS'],
    [routes.project, 'Launch · KRNL OS'],
    [routes.doc, 'Launch plan · Launch · KRNL OS'],
    [routes.board, 'Launch map · Launch · KRNL OS'],
    [routes.chat, '#launch · Launch · KRNL OS'],
    [routes.settings, 'Settings · KRNL OS'],
    [`${routes.issues}/${ids.issueId}`, `${ids.issueKey} Write the launch checklist · Launch · KRNL OS`],
  ]) {
    await page.goto(app.url(route));
    await expect(page).toHaveTitle(name);
  }
  // Closing the issue is back on the list, and so is its name.
  await page.keyboard.press('Escape');
  await expect(page).toHaveTitle('Issues · Launch · KRNL OS');
});

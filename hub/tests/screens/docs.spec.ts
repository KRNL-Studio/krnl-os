import { expect, settle, shot, test } from './app';

test('Docs lists the Launch plan, and writing in it saves', async ({ page, app }, testInfo) => {
  // The project's own: a test that makes pages makes a project for them, so none pushes this one off the first screen.
  await page.goto(app.url(`${app.routes.project}/docs`));
  await settle(page);
  await expect(page.getByRole('heading', { level: 1, name: 'Docs' })).toBeVisible();
  await page.getByRole('link', { name: 'Launch plan' }).first().click();
  await settle(page);

  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Launch plan');
  const body = page.getByRole('textbox', { name: 'Document content' });
  await body.click();
  await page.keyboard.press('ControlOrMeta+End');
  const line = `Doors open at nine (${app.stamp}).`;
  await page.keyboard.press('Enter');
  await page.keyboard.type(line);
  await expect(body).toContainText(line);
  await shot(page, testInfo, 'doc');

  // The doc saves on its own a moment after typing stops.
  await expect
    .poll(async () => (await app.rpc('query', 'docs:revisions', { docId: app.ids.docId }))[0].markdown, { timeout: 15_000 })
    .toContain(line);
  await page.reload();
  await settle(page);
  await expect(page.getByRole('textbox', { name: 'Document content' })).toContainText(line);
});

test('what is typed as a page closes is saved, and the page is not followed after that', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Left ${app.stamp}` });
  const title = `Left page ${app.stamp}`;
  const docId = await app.rpc('mutation', 'docs:create', { workspaceId, projectId, title });
  await page.goto(app.url(`/w/${workspaceId}/p/${projectId}/docs`));
  await settle(page);
  const listed = page.getByRole('main').getByRole('link', { name: title });
  await listed.first().click();
  await page.getByRole('textbox', { name: 'Document content' }).click();
  // The first letters are on their way to a server that takes its time, and the rest are typed meanwhile.
  let answer = () => {};
  const slow = new Promise<void>((resolve) => (answer = resolve));
  const saving = page.waitForRequest((request) => !!request.postData()?.includes('prosemirror:submitSteps'));
  await page.route('**/api/**', async (route) => {
    if (route.request().postData()?.includes('prosemirror:submitSteps')) await slow;
    await route.continue();
  });
  await page.keyboard.type('Typed');
  await saving;
  await page.keyboard.type(' and left.');
  await page.goBack();
  await expect(listed.first()).toBeVisible();
  answer();
  await expect
    .poll(async () => (await app.rpc('query', 'docs:revisions', { docId }))[0]?.markdown, { timeout: 15_000 })
    .toContain('Typed and left.');

  // Changed from elsewhere: the list hears of it, and nothing asks after the page's own text any more.
  let asked = 0;
  page.on('request', (request) => (asked += request.postData()?.includes('prosemirror:latestVersion') ? 1 : 0));
  await app.rpc('mutation', 'docs:update', { docId, archived: true });
  await expect(listed).toHaveCount(0);
  expect(asked).toBe(0);
});

/* The browser's own tick box is blue in every theme. The app draws it, where it can be ticked and where it cannot. */
test('a tick box in a page and in a message is in our colours', async ({ page, app }, testInfo) => {
  const { workspaceId, projectId } = app.ids;
  const markdown = '- [x] Print the badges\n- [ ] Borrow the long table';
  const { docId } = (await app.rpc('action', 'knowledge:importDocument', {
    workspaceId, projectId, title: `Ticks ${app.stamp}`, markdown, sourceId: `ticks:${app.stamp}`, sourceHash: app.stamp,
  })) as { docId: string };
  const channelId = await app.rpc('mutation', 'channels:create', { workspaceId, projectId, name: `ticks ${app.stamp}` });
  await app.rpc('mutation', 'messages:send', { channelId, body: markdown });
  const project = `/w/${workspaceId}/p/${projectId}`;
  const drawn = async (where: string, live: boolean) => {
    const boxes = page.locator(where).locator('input[type="checkbox"]');
    await expect(boxes).toHaveCount(2);
    const looks = await boxes.evaluateAll((all) =>
      all.map((box) => {
        const probe = box.parentElement!.appendChild(document.createElement('i'));
        probe.style.color = 'var(--tick)';
        const [own, want] = [getComputedStyle(box), getComputedStyle(probe).color];
        probe.remove();
        return { by: own.appearance === 'none' ? 'us' : 'the browser', filled: own.backgroundColor === want, empty: own.backgroundColor === 'rgba(0, 0, 0, 0)' };
      }),
    );
    expect(looks, where).toEqual([{ by: 'us', filled: true, empty: false }, { by: 'us', filled: false, empty: true }]);
    if (live) await expect(boxes.first()).toBeEnabled();
    else await expect(boxes.first()).toBeDisabled();
    return boxes;
  };
  for (const theme of ['dark', 'plain', 'mixed']) {
    await page.goto(app.url(`${project}/chat/${channelId}`));
    await page.evaluate((t) => localStorage.setItem('atlas.theme', t), theme);
    await page.reload();
    await drawn('.msg', false);
    await page.goto(app.url(`${project}/docs/${docId}`));
    await drawn('.docs-page', true);
    // An old version of the page, which nobody can write in.
    await page.getByRole('button', { name: 'Page actions' }).click();
    await page.getByRole('menuitem', { name: 'History' }).click();
    await page.getByRole('button', { name: 'Show', exact: true }).first().click();
    await page.getByRole('button', { name: 'Preview', exact: true }).click();
    await drawn('[role="dialog"]', false);
    await shot(page, testInfo, `ticks-${theme}`);
  }
  await page.goto(app.url(`${project}/docs/${docId}`));
  const second = (await drawn('.docs-page', true)).nth(1);
  await second.click();
  await expect(second).toBeChecked();
});

/* The way back, the menu and New left a folder's name three letters, and the menus of the editor lost their outline and
   touched the edge of the page. */
test('on a phone a folder shows its whole name, and a menu in a page keeps clear of the edges', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  await page.setViewportSize({ width: 390, height: 844 });
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Phone ${app.stamp}` });
  const folderId = await app.rpc('mutation', 'folders:create', { projectId, name: 'Notes from the meetings' });
  await page.goto(app.url(`/w/${workspaceId}/p/${projectId}/f/${folderId}`));
  await settle(page);
  const name = page.getByRole('heading', { level: 1, name: 'Notes from the meetings' });
  await expect(name).toBeVisible();
  // Nothing of it is cut off: the letters may stand a pixel out of their line.
  const [across, down] = await name.evaluate((el) => [el.scrollWidth - el.clientWidth, el.scrollHeight - el.clientHeight]);
  expect(across).toBe(0);
  expect(down).toBeLessThanOrEqual(1);

  await page.goto(app.url(`/w/${workspaceId}/p/${app.ids.projectId}/docs/${app.ids.docId}`));
  await settle(page);
  await page.getByRole('textbox', { name: 'Document content' }).click();
  await page.keyboard.press('ControlOrMeta+End');
  await page.keyboard.press('Enter');
  for (const key of ['/', '@']) {
    await page.keyboard.type(key);
    const menu = page.locator('#bn-suggestion-menu');
    await expect(menu.getByRole('option').first()).toBeVisible();
    const [box, sheet] = [(await menu.boundingBox())!, (await page.locator('main').boundingBox())!];
    expect(box.x - sheet.x).toBeGreaterThanOrEqual(8);
    expect(sheet.x + sheet.width - box.x - box.width).toBeGreaterThanOrEqual(8);
    // The box around the menu cuts nothing off it, and the menu scrolls to its last line.
    expect(await menu.evaluate((el) => getComputedStyle(el.parentElement!).overflow)).toBe('visible');
    // Its rows are drawn again as people and pages arrive.
    const last = menu.getByRole('option').last();
    await expect(async () => {
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport();
    }).toPass();
    await page.keyboard.press('Escape');
    await expect(menu).toHaveCount(0);
    await page.keyboard.press('Backspace');
  }
});

/* The finds were in the pale ink of the frame, on the pale sheet: they were there, and nobody could read them. */
test('a search in Docs can be read, and says which of its finds is a decision', async ({ page, app }) => {
  const { workspaceId, projectId } = app.ids;
  await app.rpc('mutation', 'decisions:create', { workspaceId, projectId, what: `Doors ${app.stamp} open at six`, why: 'People come straight from work' });
  await page.goto(app.url(`${app.routes.project}/docs?q=${app.stamp}`));
  const found = page.getByRole('grid', { name: 'Search results' });
  const title = found.getByText(`Doors ${app.stamp} open at six`);
  await expect(title).toBeVisible();
  await expect(found.getByText('Decision', { exact: true })).toBeVisible();
  for (const theme of ['mixed', 'dark', 'plain']) {
    await page.evaluate((t) => localStorage.setItem('atlas.theme', t), theme);
    await page.reload();
    await expect(title).toBeVisible();
    const ink = (el: Element) => getComputedStyle(el).color;
    expect(await title.evaluate(ink), theme).toBe(await page.getByRole('heading', { level: 1 }).first().evaluate(ink));
  }
});

/* The bar went with the page as soon as it was longer than the sheet: the page shrank to the sheet's height inside its column,
   and a sticky bar goes when its page ends. */
test('the bar over a long page stays up to its end', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Bar ${app.stamp}` });
  await page.setViewportSize({ width: 1280, height: 520 });
  for (let i = 0; i < 9; i++) {
    await app.rpc('mutation', 'docs:create', { workspaceId, projectId, title: `Bar ${app.stamp} ${i}` });
    await app.rpc('mutation', 'decisions:create', { workspaceId, projectId, what: `Bar ${app.stamp} ${i}`, why: 'To fill the page' });
  }
  for (const at of [`/w/${workspaceId}/p/${projectId}/docs`, `/w/${workspaceId}/p/${projectId}/decided`]) {
    await page.goto(app.url(at));
    await settle(page);
    await page.getByText(`Bar ${app.stamp} 8`).first().waitFor();
    const bar = page.locator('.page-bar, .library-head').first();
    const { y } = (await bar.boundingBox())!;
    await bar.evaluate((el) => {
      let box: HTMLElement | null = el as HTMLElement;
      while (box && !(box.scrollHeight > box.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(box).overflowY))) box = box.parentElement;
      box!.scrollTop = 1e6;
    });
    await expect(page.getByText(`Bar ${app.stamp} 8`)).not.toBeInViewport();
    expect(Math.round((await bar.boundingBox())!.y)).toBe(Math.round(y));
  }
});

/* A page of 30,000 words draws its blocks as they come near, and each finds its size only then. */
test('a long page keeps its bar, and a heading far down is where a press on it goes', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Long ${app.stamp}` });
  const part = (i: number) => [`## Part ${i} ${app.stamp}`, ...Array.from({ length: 12 }, (_, n) => `Line ${n} of part ${i}. `.repeat(3 + ((n * 7) % 30)))];
  const markdown = Array.from({ length: 16 }, (_, i) => part(i + 1).join('\n\n')).join('\n\n');
  const { docId } = (await app.rpc('action', 'knowledge:importDocument', {
    workspaceId, projectId, title: `Long page ${app.stamp}`, markdown, sourceId: `long:${app.stamp}`, sourceHash: app.stamp,
  })) as { docId: string };
  await page.setViewportSize({ width: 1600, height: 900 });
  await page.goto(app.url(`/w/${workspaceId}/p/${projectId}/docs/${docId}`));
  await settle(page);
  const outline = page.getByRole('navigation', { name: 'On this page' });
  await outline.waitFor();
  const bar = page.locator('.page-bar').last();
  const { y, height } = (await bar.boundingBox())!;
  for (const i of [14, 3, 9]) {
    const name = `Part ${i} ${app.stamp}`;
    await outline.getByRole('button', { name }).click();
    await expect(outline.getByRole('button', { name })).toHaveAttribute('aria-current', 'location');
    const heading = page.getByRole('heading', { name, exact: true });
    // It stands just under the bar, and the bar has not moved.
    await expect.poll(async () => Math.round((await heading.boundingBox())!.y - y - height)).toBeLessThan(90);
    expect((await heading.boundingBox())!.y).toBeGreaterThan(y + height);
    expect(Math.round((await bar.boundingBox())!.y)).toBe(Math.round(y));
  }
});

test('every letter arrives, typed straight after Enter or after the key for the end of the page', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Last ${app.stamp}` });
  // Longer than the part of a page that is always drawn (page.css).
  const markdown = Array.from({ length: 45 }, (_, i) => `Line ${i + 1}.`).join('\n\n');
  const { docId } = (await app.rpc('action', 'knowledge:importDocument', {
    workspaceId, projectId, title: `Last word ${app.stamp}`, markdown, sourceId: `last:${app.stamp}`, sourceHash: app.stamp,
  })) as { docId: string };
  await page.goto(app.url(`/w/${workspaceId}/p/${projectId}/docs/${docId}`));
  const lines = page.locator('.bn-editor p');
  await expect(lines).toHaveCount(45);
  await settle(page);
  await lines.nth(1).click();
  const end = 'ControlOrMeta+End';
  // The second press used to leave the caret behind the last line, and the typing went wherever it had been before.
  for (const word of [' First', ' Second']) {
    await page.keyboard.press(end);
    await page.keyboard.press(end);
    await page.keyboard.type(word);
  }
  // A new block counted as off the screen until the next frame, and dropped what was typed in it by then.
  const typed = Array.from({ length: 25 }, (_, i) => `Please ${i}`);
  for (const line of typed) {
    await page.keyboard.press('Enter');
    await page.keyboard.type(line);
  }
  await expect.poll(async () => (await lines.allInnerTexts()).slice(43)).toEqual(['Line 44.', 'Line 45. First Second', ...typed]);
  await page.keyboard.press('Home');
  // The browser tells the page that the caret moved by its next frame.
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await page.keyboard.press('ControlOrMeta+Shift+End');
  await page.keyboard.type('Done.');
  await expect(lines.last()).toHaveText('Done.');
});

/* The plus beside a line hung off the sheet, the format bar touched its edge, and a phone hid the last of what a page can do. */
test.describe('with a finger', () => {
  test.use({ hasTouch: true, viewport: { width: 834, height: 1112 } });

  test('what stands beside, over and above the text is on the page', async ({ page, app }, testInfo) => {
    const { workspaceId } = app.ids;
    const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Finger ${app.stamp}` });
    const { docId } = (await app.rpc('action', 'knowledge:importDocument', {
      workspaceId, projectId, title: `Finger ${app.stamp}`, markdown: `${'Bring the long table and the small lamps to the hall before six. '.repeat(3)}\n\nThen go home.`,
      sourceId: `finger:${app.stamp}`, sourceHash: app.stamp,
    })) as { docId: string };
    await page.goto(app.url(`/w/${workspaceId}/p/${projectId}/docs/${docId}`));
    await settle(page);
    const line = page.locator('.bn-editor p').first();
    const inside = async (of: string, room: number) => {
      const [box, sheet] = [(await page.locator(of).boundingBox())!, (await page.locator('main').boundingBox())!];
      expect(box.x - sheet.x, of).toBeGreaterThanOrEqual(room);
      expect(sheet.x + sheet.width - box.x - box.width, of).toBeGreaterThanOrEqual(room);
      return box;
    };
    const { x, width } = (await line.boundingBox())!;
    await line.hover();
    await expect(page.locator('.bn-side-menu')).toBeVisible();
    const handles = await inside('.bn-side-menu', 0);
    expect(handles.x + handles.width).toBeLessThanOrEqual(x);
    await line.dblclick({ position: { x: width - 40, y: 10 } });
    await expect(page.locator('.bn-toolbar')).toBeVisible();
    const bar = await inside('.bn-toolbar', 8);
    const middles = await page.locator('.bn-toolbar button').evaluateAll((all) => all.map((el) => { const r = el.getBoundingClientRect(); return r.y + r.height / 2; }));
    for (const middle of middles) expect(Math.abs(middle - bar.y - bar.height / 2)).toBeLessThanOrEqual(1);
    await shot(page, testInfo, 'tablet-tools');

    // The tabs of the page's panel stay inside it.
    await page.getByRole('button', { name: 'Panel', exact: true }).tap();
    const tab = page.getByRole('tab', { name: 'Outline' });
    await expect(tab).toBeVisible();
    const tops = await tab.evaluate((el) => [el, el.closest('[data-slot="sheet-content"]')!].map((box) => box.getBoundingClientRect().top));
    expect(tops[0] - tops[1]).toBeGreaterThanOrEqual(4);
    await page.getByRole('button', { name: 'Close panel' }).tap();
    await expect(tab).toHaveCount(0);

    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('button', { name: 'Page actions' }).tap();
    const menu = page.getByRole('menu');
    await expect(menu).toBeVisible();
    await expect(menu.getByRole('menuitem', { name: 'Archive page' })).toBeInViewport({ ratio: 1 });
    expect(await menu.evaluate((el) => el.scrollHeight - el.clientHeight)).toBe(0);
  });

  test('on a phone the three dots of a page open its menu, wherever pages are listed', async ({ page, app }) => {
    const { workspaceId } = app.ids;
    const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Dots ${app.stamp}` });
    const folderId = await app.rpc('mutation', 'folders:create', { projectId, name: 'Hall' });
    const titles = [`Lamps ${app.stamp}`, `The long table, the chairs and everything else we have to carry ${app.stamp}`, `Badges ${app.stamp}`, `Coffee ${app.stamp}`, `Exit ${app.stamp}`];
    for (const title of titles) await app.rpc('mutation', 'docs:create', { workspaceId, projectId, folderId, title });
    await page.setViewportSize({ width: 390, height: 844 });
    for (const at of [`/w/${workspaceId}/docs`, `/w/${workspaceId}/p/${projectId}/f/${folderId}`]) {
      await page.goto(app.url(at));
      await settle(page);
      for (const title of titles) {
        const dots = page.getByRole('button', { name: `More actions for ${title}` });
        await dots.scrollIntoViewIfNeeded();
        // The finger lands anywhere on them, not only in the middle.
        const under = await dots.evaluate((el) => {
          const { left, top, width, height } = el.getBoundingClientRect();
          return [[0.5, 0.5], [0.1, 0.5], [0.9, 0.5], [0.5, 0.1], [0.5, 0.9]].map(([x, y]) => el.contains(document.elementFromPoint(left + width * x, top + height * y)));
        });
        expect(under, `${title} in ${at}`).toEqual([true, true, true, true, true]);
        await dots.tap();
        await expect(page.getByRole('menuitem', { name: 'Copy link' })).toBeVisible();
        expect(new URL(page.url()).pathname).toBe(at);
        await page.keyboard.press('Escape');
        await expect(page.getByRole('menuitem', { name: 'Copy link' })).toHaveCount(0);
      }
    }
  });

  test('on a phone the issues of a folder keep their keys and stand under its pages', async ({ page, app }) => {
    const { workspaceId } = app.ids;
    const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Keys ${app.stamp}` });
    const folderId = await app.rpc('mutation', 'folders:create', { projectId, name: 'Hall' });
    await app.rpc('mutation', 'docs:create', { workspaceId, projectId, folderId, title: 'Hall plan' });
    const { id, key } = await app.rpc('mutation', 'issues:create', { projectId, title: 'Ask the caterer about the numbers and whether the long table fits in the hall' });
    await app.rpc('mutation', 'folders:file', { kind: 'issue', id, folderId });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(app.url(`/w/${workspaceId}/p/${projectId}/f/${folderId}`));
    const said = page.getByText(key, { exact: true });
    await expect(said).toBeVisible();
    expect(await said.evaluate((el) => { for (let at: Element | null = el; at && at.getAttribute('data-slot') !== 'list-row'; at = at.parentElement) if (at.scrollWidth > at.clientWidth && getComputedStyle(at).display !== 'inline') return at.className; return null; })).toBeNull();
    const [card, mark] = [await page.locator('.paper').first().boundingBox(), await page.locator('[data-slot=row-lead] svg').first().boundingBox()];
    expect(Math.abs(mark!.x - card!.x)).toBeLessThanOrEqual(4);
  });
});

test("a project's long name on a Docs card ends in an ellipsis, not halfway through a letter", async ({ page, app }, testInfo) => {
  const { workspaceId } = app.ids;
  const name = `Spring trade fair and open days ${app.stamp}`;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name });
  await app.rpc('mutation', 'docs:create', { workspaceId, projectId, title: `Stands ${app.stamp}` });
  await page.goto(app.url(`/w/${workspaceId}/docs`));
  await settle(page);
  const said = page.getByRole('main').getByText(name, { exact: true });
  await expect(said).toBeVisible();
  // An ellipsis is only drawn by the box that holds the words themselves, and never by a flex one.
  expect(await said.evaluate((el) => ({ cut: el.scrollWidth > el.clientWidth, ends: getComputedStyle(el).textOverflow, flex: getComputedStyle(el).display.includes('flex') }))).toEqual({ cut: true, ends: 'ellipsis', flex: false });
  await shot(page, testInfo, 'docs-card-long-project');
});

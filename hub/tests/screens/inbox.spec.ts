import { expect, settle, shot, test } from './app';

test('a mention lands in the inbox live, opens beside the list, and E is done with it', async ({ page, app }, testInfo) => {
  const { workspaceId } = app.ids;
  const bea = await app.person('bea');
  // Start from an empty inbox, so the run does not depend on what came before.
  const open = (await app.rpc('query', 'inbox:list', { workspaceId })) as { n: { _id: string } }[];
  if (open.length) await app.rpc('mutation', 'inbox:markManyDone', { workspaceId, ids: open.map((i) => i.n._id) });

  await page.goto(app.url(app.routes.inbox));
  await settle(page);
  const nothing = page.getByRole('heading', { name: /^Nothing needs you/ });
  await expect(nothing).toBeVisible();

  // Bea mentions Verify Owner in #general while the inbox is open: the item arrives without a reload.
  const ws = await app.rpc('query', 'workspaces:get', { workspaceId });
  const general = ws.channels.find((c: { projectId?: string; name: string }) => !c.projectId && c.name === 'general');
  const words = `can you check the venue list? (${app.stamp})`;
  await bea.rpc('mutation', 'messages:send', { channelId: general._id, body: `<@${ws.me._id}> ${words}` });
  const row = page.getByRole('row').filter({ hasText: words });
  await expect(row).toContainText('#general');
  // The message is the headline, and the reply box is under it.
  await row.click();
  const sheet = page.locator('.inbox-sheet:not([data-flying])');
  await expect(sheet.getByRole('heading', { level: 1 })).toContainText('Can you check the venue list?');
  await expect(sheet.getByRole('textbox', { name: 'Reply to Bea' })).toBeVisible();
  await shot(page, testInfo, 'inbox-mention');

  await page.keyboard.press('e');
  await expect(nothing).toBeVisible();
  // The row leaves the screen before the server has saved it, so ask until the server agrees.
  // Only this test's item: the other worker's tests may add to the same inbox meanwhile.
  await expect
    .poll(async () => JSON.stringify(await app.rpc('query', 'inbox:list', { workspaceId })))
    .not.toContain(app.stamp);
});

test('in the Tree layout the list and what it opens share one place, with a way back at the top', async ({ page, app }, testInfo) => {
  const { workspaceId } = app.ids;
  const bea = await app.person('bea');
  await page.addInitScript(() => localStorage.setItem('atlas.layout', 'tree'));
  await page.goto(app.url(app.routes.inbox));
  await settle(page);
  const ws = await app.rpc('query', 'workspaces:get', { workspaceId });
  const general = ws.channels.find((c: { projectId?: string; name: string }) => !c.projectId && c.name === 'general');
  const words = `is the hall booked? (${app.stamp})`;
  await bea.rpc('mutation', 'messages:send', { channelId: general._id, body: `<@${ws.me._id}> ${words}` });
  const row = page.getByRole('row').filter({ hasText: words });
  await row.click();
  const sheet = page.locator('.inbox-sheet:not([data-flying])');
  const back = sheet.getByRole('button', { name: 'Inbox' });
  await expect(row).toBeHidden();
  await shot(page, testInfo, 'inbox-tree');
  // A small button in the corner, not a bar across the sheet.
  const [button, whole] = [(await back.boundingBox())!, (await sheet.boundingBox())!];
  expect(button.width).toBeLessThan(140);
  expect(button.x - whole.x).toBeLessThan(80);
  expect(button.y - whole.y).toBeLessThan(80);
  await back.click();
  await expect(row).toBeVisible();

  // Done with it, so the tests that look for an empty inbox find one.
  await row.click();
  await expect(back).toBeVisible();
  await page.keyboard.press('e');
  await expect
    .poll(async () => JSON.stringify(await app.rpc('query', 'inbox:list', { workspaceId })))
    .not.toContain(app.stamp);
});

test('a long list keeps its lines one under the other, and still, however far it is scrolled', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const bea = await app.person('bea');
  const ws = await app.rpc('query', 'workspaces:get', { workspaceId });
  const general = ws.channels.find((c: { projectId?: string; name: string }) => !c.projectId && c.name === 'general');
  // Some take one line and some take two, so no two rows can be trusted to be the same height.
  for (let i = 0; i < 40; i++)
    await bea.rpc('mutation', 'messages:send', {
      channelId: general._id,
      body: `<@${ws.me._id}> ${i % 3 ? `is table ${i} set?` : `could you go over the whole seating plan for table ${i} with the caterer before Friday?`} (${app.stamp})`,
    });
  await page.goto(app.url(app.routes.inbox));
  await settle(page);
  // They came from one place, so they are one row until it is opened.
  await page.getByRole('button', { name: /^\+\d+ more from #general$/ }).click();
  await page.evaluate(() => {
    const at = document.querySelector<HTMLElement>('.index-scroll')!;
    const seen = { wrong: new Set<string>(), frames: 0 };
    const look = () => {
      seen.frames++;
      const lines = [...at.querySelectorAll<HTMLElement>('[data-thing]')].map((e) => ({ e, i: Number(e.dataset.index), at: e.getBoundingClientRect() }));
      const box = at.getBoundingClientRect();
      lines.forEach((line, n) => {
        const above = lines[n - 1];
        if (above && (line.i !== above.i + 1 || Math.abs(line.at.top - above.at.bottom) > 1)) seen.wrong.add(`line ${line.i} is not under line ${above.i}`);
      });
      const [first, last] = [lines[0], lines[lines.length - 1]];
      if (first.i && first.at.top > box.top) seen.wrong.add(`nothing above line ${first.i}`);
      if (last.at.bottom < box.bottom - 1 && at.scrollTop + at.clientHeight < at.scrollHeight - 40) seen.wrong.add(`nothing under line ${last.i}`);
      requestAnimationFrame(look);
    };
    requestAnimationFrame(look);
    Object.assign(window, { seen });
  });
  const scroll = (to: number) =>
    page.evaluate(
      (to) =>
        new Promise<void>((done) => {
          const at = document.querySelector<HTMLElement>('.index-scroll')!;
          const end = to * (at.scrollHeight - at.clientHeight);
          const step = () => {
            const left = end - at.scrollTop;
            if (Math.abs(left) < 2) return done();
            const before = at.scrollTop;
            at.scrollTop += Math.sign(left) * Math.min(90, Math.abs(left));
            // The end of the list, wherever it turned out to be.
            if (at.scrollTop === before) return done();
            requestAnimationFrame(step);
          };
          step();
        }),
      to,
    );
  for (const to of [1, 0.4, 0.7, 0]) await scroll(to);
  // Straight to the middle, then up over lines that nobody has seen yet.
  await page.evaluate(() => {
    const at = document.querySelector<HTMLElement>('.index-scroll')!;
    at.scrollTop = at.scrollHeight / 2;
  });
  await scroll(0.2);
  const { wrong, frames, tall } = await page.evaluate(() => {
    const { seen } = window as unknown as { seen: { wrong: Set<string>; frames: number } };
    return { wrong: [...seen.wrong], frames: seen.frames, tall: document.querySelector('.index-scroll')!.scrollHeight };
  });
  expect(tall).toBeGreaterThan(2500);
  expect(frames).toBeGreaterThan(40);
  expect(wrong).toEqual([]);

  // What can be done with a ticked line is at the foot of the page. The bar's own style sheet comes after the Inbox's.
  const line = page.locator('.index-scroll [data-thing]').filter({ hasText: app.stamp }).first();
  await line.hover();
  await line.getByRole('checkbox').first().click();
  const bar = page.getByRole('toolbar', { name: 'Selected inbox items' });
  await expect(bar).toBeVisible();
  const at = (await bar.boundingBox())!;
  expect(page.viewportSize()!.height - at.y - at.height).toBeLessThan(80);

  const mine = ((await app.rpc('query', 'inbox:list', { workspaceId })) as { n: { _id: string; preview?: string; title: string } }[]).filter((i) => `${i.n.title} ${i.n.preview}`.includes(app.stamp));
  await app.rpc('mutation', 'inbox:markManyDone', { workspaceId, ids: mine.map((i) => i.n._id) });
});

test('the inbox has its rows before the code that draws a print is asked for', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const { me } = await app.rpc('query', 'workspaces:get', { workspaceId });
  const bea = await app.person('bea');
  await bea.rpc('mutation', 'issues:create', { projectId: app.ids.projectId, title: `Hang the lights ${app.stamp}`, status: 'todo', assigneeId: me._id });

  // The files that draw a print, as the dev server names them and as a build does. All of it comes through paintStills, and a build
  // may put the others together.
  const asked: string[] = [];
  page.on('request', (r) => {
    const file = /\/(?:print\/app|world|assets)\/((?:paintStills|still|field)[-.][^/]*)$/.exec(new URL(r.url()).pathname);
    if (file) asked.push(file[1]);
  });
  let answer = () => {};
  const held = new Promise<void>((resolve) => (answer = resolve));
  await page.route('**/api/rpc', async (route) => {
    if (route.request().postData()?.includes('inbox:list')) await held;
    await route.continue();
  });
  await page.goto(app.url(app.routes.inbox));
  await expect(page.locator('[data-slot="page-loading"], [data-slot="skeleton"]').first()).toBeVisible();
  // The browser has nothing left to do but wait, which is when the print used to come in.
  for (let i = 0; i < 3; i++) await page.evaluate(() => new Promise((done) => requestIdleCallback(done)));
  expect(asked).toEqual([]);

  answer();
  await expect(page.getByRole('row').filter({ hasText: app.stamp })).toBeVisible();
  const mine = ((await app.rpc('query', 'inbox:list', { workspaceId })) as { n: { _id: string; preview?: string; title: string } }[]).filter((i) => `${i.n.title} ${i.n.preview}`.includes(app.stamp));
  await app.rpc('mutation', 'inbox:markManyDone', { workspaceId, ids: mine.map((i) => i.n._id) });
  // It is still made ready, for the next page.
  await expect.poll(() => asked.join()).toContain('paintStills');
});

test('where a row came from is cut short with its dots against the comma', async ({ app }) => {
  const { page, rpc } = await app.newcomer();
  const other = await app.newcomer();
  // Several names, since how much room is left over depends on the letter that does not fit.
  for (const end of ['North', 'Isles', 'Wharf']) {
    const workspaceId = await rpc('mutation', 'workspaces:create', { name: `Harbour & Fennel Design ${end} Cooperative of Makers` });
    const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Cabins' });
    const me = (await rpc('query', 'workspaces:get', { workspaceId })).me._id;
    const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
    await other.rpc('mutation', 'rooms:enter', { code: display });
    await other.rpc('mutation', 'issues:create', { projectId, title: `Choose the timber for ${end}`, status: 'todo', assigneeId: me });
    await page.goto(app.url(`/w/${workspaceId}/inbox`));
  }
  const cut = page.locator('.inbox-row [data-slot=row-description] .truncate').filter({ hasText: 'Harbour' });
  await expect(cut).toHaveCount(3);
  await expect
    .poll(() =>
      cut.evaluateAll((spaces) =>
        spaces.map((space) => {
          const pen = document.createElement('canvas').getContext('2d')!;
          pen.font = getComputedStyle(space).font;
          const words = document.createRange();
          const text = space.firstChild!;
          words.setStart(text, 0);
          const { left, right } = space.getBoundingClientRect();
          const room = right - left - pen.measureText('…').width;
          let dots = 0;
          for (let end = 1; end <= text.textContent!.length; end++) {
            words.setEnd(text, end);
            const { width } = words.getBoundingClientRect();
            if (width > room) break;
            dots = left + width + pen.measureText('…').width;
          }
          return Math.abs(space.nextElementSibling!.getBoundingClientRect().left - dots) < 0.5;
        }),
      ),
    )
    .toEqual([true, true, true]);
});

test('the tick boxes stay while the ticked row is scrolled off the screen', async ({ page, app }) => {
  const { workspaceId } = app.ids;
  const bea = await app.person('bea');
  const ws = await app.rpc('query', 'workspaces:get', { workspaceId });
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Ticks ${app.stamp}` });
  // More things than fit, so the first row leaves the page once it is scrolled away.
  await Promise.all(
    Array.from({ length: 24 }, async (_, i) => {
      const { id } = await app.rpc('mutation', 'issues:create', { projectId, title: `Stand ${i}` });
      await bea.rpc('mutation', 'issues:comment', { issueId: id, body: `<@${ws.me._id}> about stand ${i} (${app.stamp})` });
    }),
  );
  await page.goto(app.url(app.routes.inbox));
  await settle(page);
  const first = page.getByRole('row').filter({ hasText: app.stamp }).first();
  // A box that is put away is still there, at no opacity, and so counts as visible.
  const lastBox = () =>
    page.locator('.inbox-list').getByRole('checkbox').last().evaluate((el) => {
      let shown = 1;
      for (let at: Element | null = el; at; at = at.parentElement) shown *= Number(getComputedStyle(at).opacity);
      return shown;
    });
  await expect.poll(lastBox).toBe(0);
  await first.hover();
  await first.getByRole('checkbox').click();
  await expect.poll(lastBox).toBe(1);

  const ticked = page.getByRole('row', { selected: true });
  await expect(ticked).toHaveCount(1);
  await expect.poll(async () => {
    await page.mouse.wheel(0, 400);
    return ticked.count();
  }).toBe(0);
  await expect(page.getByRole('toolbar', { name: 'Selected inbox items' })).toContainText('1 selected');
  await page.mouse.move(0, 0);
  await expect.poll(lastBox).toBe(1);

  // The next test starts without these.
  const mine = ((await app.rpc('query', 'inbox:list', { workspaceId })) as { n: { _id: string } }[]).filter((x) => JSON.stringify(x).includes(app.stamp));
  await app.rpc('mutation', 'inbox:markManyDone', { workspaceId, ids: mine.map((x) => x.n._id) });
});

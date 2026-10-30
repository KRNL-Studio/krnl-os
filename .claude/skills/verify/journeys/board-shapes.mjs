/* Shapes for diagrams (KOB-104): the rail's Shape button offers a rectangle, an ellipse and a decision
   diamond. A diamond is made, labelled, resized and connected to a card; an ellipse comes from the
   keyboard (S); the inspector turns a plain card into a rectangle. Each is read back from the server's
   snapshot, then from the canvas after a reload. At phone width the Shape button and its menu are on
   the bottom bar, and a shape made there is labelled and saved.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-shapes.mjs
   (and --phone). */

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1280) < 640;
  const frame = async () => {
    for (let i = 0; i < 200; i++) {
      const f = page.frames().find((x) => x.url().includes('/canvas/'));
      if (f && (await f.evaluate(() => !!document.querySelector('#viewport [data-c]')).catch(() => false))) {
        await page.waitForTimeout(400);
        return f;
      }
      await page.waitForTimeout(50);
    }
    throw new Error('the board did not open');
  };
  const open = async () => {
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
    const f = await frame();
    await page.locator('iframe[src^="/canvas/"]').focus();
    await f.evaluate(() => document.body.focus());
    return f;
  };
  // The snapshot is written a moment after the server confirms the last change.
  const saved = async (ok, what) => {
    for (let i = 0; i < 80; i++) {
      const b = JSON.parse((await rpc('query', 'boards:load', { boardId })).board);
      if (ok(b)) return b;
      await page.waitForTimeout(250);
    }
    throw new Error(`not saved: ${what}`);
  };
  const words = (c) => c.components.map((k) => k.text ?? '').join(' ');

  const boardId = await rpc('mutation', 'boards:create', {
    workspaceId,
    projectId,
    name: `Shapes ${Date.now().toString(36)}`,
    board: JSON.stringify({
      id: 'sh1',
      name: 'Shapes',
      flow: false,
      links: [],
      arrows: [],
      cards: [
        {
          id: 'S',
          x: 0,
          y: 0,
          width: { mode: 'fixed', value: 300 },
          height: { mode: 'hug' },
          chrome: { background: true, border: true, fill: 'white' },
          components: [{ id: 'ks', kind: 'text', text: 'Build ready' }],
          children: [],
        },
      ],
    }),
  });
  let f = await open();

  // The rail's Shape button opens a menu of three shapes.
  const shapeBtn = f.locator('#tools').getByRole('button', { name: 'Add a shape' });
  await f.evaluate(() => Atlas.select('S', null));
  await page.waitForTimeout(150);
  await shapeBtn.click();
  const menu = f.getByRole('menu', { name: 'Shapes' });
  await menu.waitFor();
  const items = await menu.getByRole('menuitem').allInnerTexts();
  expect(
    items.length === 3 && /Rectangle/.test(items[0]) && /Ellipse/.test(items[1]) && /Diamond/.test(items[2]),
    'the Shape menu offers a rectangle, an ellipse and a decision diamond',
    items,
  );
  expect((await shapeBtn.getAttribute('aria-expanded')) === 'true', 'the Shape button says its menu is open');
  await shot('board-shapes-menu');

  // A diamond, with the caret in it: its label is typed straight away.
  await menu.getByRole('menuitem', { name: /Diamond/ }).click();
  await page.waitForTimeout(250);
  expect(await menu.isHidden(), 'the menu closes once a shape is chosen');
  await page.keyboard.type('Ship it?');
  await page.waitForTimeout(150);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(250);
  let board = await saved((b) => b.cards.some((c) => c.chrome.shape === 'diamond' && words(c).includes('Ship it?')), 'the labelled diamond');
  const diamond = board.cards.find((c) => c.chrome.shape === 'diamond');
  expect(diamond.width.mode === 'fixed' && diamond.height.mode === 'fixed', 'a new diamond has a fixed size', [diamond.width, diamond.height]);
  expect(diamond.y > 0, 'the diamond goes under the selected card, not on top of it', diamond.y);
  const drawn = await f.evaluate((id) => {
    const el = document.querySelector(`#viewport [data-c="${id}"]`);
    return { cls: el.className, outline: !!el.querySelector('svg.shapebg path'), text: el.querySelector('[data-edit="text"]').textContent.trim() };
  }, diamond.id);
  expect(/shape-diamond/.test(drawn.cls) && drawn.outline && drawn.text === 'Ship it?', 'the canvas draws a diamond with its label', drawn);

  if (phone) {
    await shot('board-shapes-phone');
    return;
  }

  // Resized from its corner: it keeps being a diamond, wider and taller.
  await f.evaluate((id) => Atlas.select(id, null), diamond.id);
  await page.waitForTimeout(200);
  const handle = f.locator(`#viewport [data-c="${diamond.id}"] .rz.se`);
  const box = await handle.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 60, box.y + 40, { steps: 8 });
  await page.mouse.move(box.x + 100, box.y + 70, { steps: 8 });
  await page.mouse.up();
  await page.waitForTimeout(300);
  board = await saved((b) => {
    const d = b.cards.find((c) => c.id === diamond.id);
    return d.width.value > diamond.width.value + 40 && d.height.value > diamond.height.value + 30;
  }, 'the bigger diamond');

  // Connected from the keyboard: the card above, C, down to the diamond, Enter.
  await f.evaluate(() => Atlas.select('S', null));
  await page.waitForTimeout(200);
  await page.keyboard.press('c');
  await page.waitForTimeout(150);
  await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(150);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  board = await saved((b) => b.arrows.some((a) => a.from.cardId === 'S' && a.to.cardId === diamond.id), 'the arrow to the diamond');

  // An ellipse from the keyboard: S opens the menu with the first shape focused.
  await f.evaluate(() => Atlas.select(null, null));
  await f.evaluate(() => document.body.focus());
  await page.keyboard.press('s');
  await menu.waitFor();
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForTimeout(250);
  await page.keyboard.type('Done');
  await page.keyboard.press('Escape');
  board = await saved((b) => b.cards.some((c) => c.chrome.shape === 'ellipse' && words(c).includes('Done')), 'the ellipse');

  // The inspector turns the plain card into a rectangle, and says so.
  await f.evaluate(() => Atlas.select('S', null));
  await page.waitForTimeout(150);
  if (await f.locator('body.sidehidden').count()) await f.locator('#toggleSide').click();
  await f.locator('#tabs [data-tab="selection"]').click();
  const rect = f.locator('#side').getByRole('button', { name: 'Rectangle', exact: true });
  await rect.click();
  await page.waitForTimeout(250);
  expect((await rect.getAttribute('aria-pressed')) === 'true', 'the inspector shows the card is a rectangle now');
  board = await saved((b) => b.cards.find((c) => c.id === 'S').chrome.shape === 'rectangle', 'the rectangle');
  await shot('board-shapes-diagram');

  // After a reload the diagram is the same: three shapes, their words, sizes and the arrow.
  f = await open();
  const after = await f.evaluate((id) => {
    const card = (cid) => {
      const el = document.querySelector(`#viewport [data-c="${cid}"]`);
      const r = el.getBoundingClientRect();
      return { cls: el.className, text: el.querySelector('[data-edit="text"]').textContent.trim(), w: r.width, h: r.height };
    };
    return {
      diamond: card(id),
      start: card('S'),
      ellipse: [...document.querySelectorAll('#viewport .card.shape-ellipse [data-edit="text"]')].map((el) => el.textContent.trim()),
      arrows: document.querySelectorAll('#wires path').length,
    };
  }, diamond.id);
  expect(/shape-diamond/.test(after.diamond.cls) && after.diamond.text === 'Ship it?', 'the diamond is still a diamond after a reload', after.diamond);
  expect(/shape-rectangle/.test(after.start.cls), 'the rectangle is still a rectangle after a reload', after.start.cls);
  expect(after.ellipse.includes('Done'), 'the ellipse is still there after a reload', after.ellipse);
  expect(after.arrows >= 1, 'the arrow is still drawn after a reload', after.arrows);
  const read = board.cards.find((c) => c.id === diamond.id);
  expect(read.width.value >= diamond.width.value + 40, 'the diamond keeps its new size', read.width);
  await shot('board-shapes-reloaded');
};

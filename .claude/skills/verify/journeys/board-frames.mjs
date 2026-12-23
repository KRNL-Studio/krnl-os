import assert from 'node:assert/strict';

/* Frames (KOB-105). A board of a title and three points joined in a row: Present walks it card by card.
   Two cards are picked with a click and a shift-click and framed with the bar over them, and the frame
   is named where it is drawn. The server's board holds the frame with its two cards, the canvas draws it
   round them, and Present shows it as one stop under its name. After a reload the frame, its name and its
   cards are as they were. The inspector renames it (Undo puts the name back), a third card is put in it
   with the inspector's switch, and Remove frame takes it away while its cards stay.

   At phone width there is no shift-click: one card is tapped, framed and named, and the frame is checked
   after a reload and in Present.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-frames.mjs
   (and --phone). */

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1280) < 640;
  const tag = phone ? '-phone' : '';
  const mod = process.platform === 'darwin' ? 'Meta' : 'Control';

  const canvas = async () => {
    for (let i = 0; i < 300; i++) {
      const f = page.frames().find((x) => x.url().includes('/canvas/'));
      if (f && (await f.evaluate(() => !!window.Atlas?.board && document.body.dataset.route === 'board').catch(() => false))) {
        await page.waitForTimeout(400);
        return f;
      }
      await page.waitForTimeout(50);
    }
    throw new Error('the board did not open');
  };
  const saved = async (ok, what) => {
    for (let i = 0; i < 80; i++) {
      const b = JSON.parse((await rpc('query', 'boards:load', { boardId })).board);
      if (ok(b)) return b;
      await page.waitForTimeout(250);
    }
    throw new Error(`not saved: ${what}`);
  };
  const tap = (loc) => (phone ? loc.tap() : loc.click());

  /* ---- a title and three points in a row, the points joined by arrows */
  const card = (id, x, y, words) => ({
    id, x, y, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [{ id: `k${id}`, kind: 'text', text: words }], children: [],
  });
  const board = {
    id: 'b', name: 'Talk', theme: 'paper', flow: false, links: [],
    cards: [card('ctitle', 0, 0, 'Why frames'), card('cone', 0, 200, 'First point'), card('ctwo', 400, 200, 'Second point'), card('cend', 800, 200, 'To close')],
    arrows: [
      { id: 'a1', from: { cardId: 'cone' }, to: { cardId: 'ctwo' } },
      { id: 'a2', from: { cardId: 'ctwo' }, to: { cardId: 'cend' } },
    ],
  };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Frames ${Date.now().toString(36)}`, board: JSON.stringify(board) });
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
  let f = await canvas();
  const stops = () => f.evaluate(() => deriveStops(Atlas.board).length);
  assert.equal(await stops(), 4, 'Present does not walk the four cards one by one');

  /* ---- pick the cards, then Frame in the bar over them */
  const members = phone ? ['cone'] : ['cone', 'ctwo'];
  await tap(f.locator('#viewport [data-c="cone"]'));
  if (!phone) await f.locator('#viewport [data-c="ctwo"]').click({ modifiers: ['Shift'] });
  await page.waitForTimeout(300);
  const frameBtn = f.getByRole('toolbar').getByRole('button', { name: phone ? 'Frame this card' : 'Frame 2 cards' });
  await tap(frameBtn);
  // The name is written where the frame is drawn, straight away.
  const field = f.getByRole('textbox', { name: 'Frame name' });
  await field.waitFor();
  assert.equal(await field.inputValue(), 'Frame 1', 'a new frame is not given a name to change');
  assert.ok(await field.evaluate((el) => el === document.activeElement && el.selectionEnd - el.selectionStart === el.value.length), 'the name is not ready to be written over');
  await shot(`board-frames-naming${tag}`);
  await page.keyboard.type('The middle');
  await page.keyboard.press('Enter');
  let b = await saved((x) => x.frames?.[0]?.name === 'The middle', 'the named frame');
  assert.deepEqual(b.frames[0].members.map((m) => m.cardId), members, 'the frame does not hold the cards that were picked');

  // Drawn round its cards, under its name.
  const drawn = () =>
    f.evaluate(() => {
      const el = document.querySelector('#frames .frame');
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const inside = [...document.querySelectorAll('#viewport > [data-c]')].filter((c) => {
        const q = c.getBoundingClientRect();
        return q.left >= r.left && q.right <= r.right && q.top >= r.top && q.bottom <= r.bottom;
      });
      return { name: el.querySelector('.framename')?.textContent, inside: inside.map((c) => c.dataset.c).sort() };
    });
  assert.deepEqual(await drawn(), { name: 'The middle', inside: [...members].sort() }, 'the frame is not drawn round its cards');
  await f.evaluate(() => Atlas.select(null, null));
  await page.waitForTimeout(300);
  await shot(`board-frames-drawn${tag}`);

  /* ---- after a reload: the same frame, name and cards */
  await page.reload();
  f = await canvas();
  assert.deepEqual(await drawn(), { name: 'The middle', inside: [...members].sort() }, 'the frame is not the same after a reload');

  /* ---- Find lists the frame by its name, and choosing it shows the whole frame (KOB-155) */
  await f.evaluate(() => { camera.fitTo([{ x: 90000, y: 90000, _w: 10, _h: 10 }], 1); openFind(); });
  await f.locator('#findInput').fill('middle');
  const found = f.locator('#findList [role="option"]').filter({ hasText: 'The middle' });
  await found.waitFor();
  assert.match(await f.locator('#findCount').textContent(), /^1 frame/, 'the count does not name the frame');
  assert.match(await found.textContent(), /Frame$/, 'the result does not say it is a frame');
  await tap(found);
  await page.waitForTimeout(500);
  const framed = await f.evaluate(() => {
    const r = document.querySelector('#frames .frame').getBoundingClientRect();
    return r.width > 0 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
  });
  assert.ok(framed, 'choosing the frame in Find does not show the whole frame');
  await shot(`board-frames-found${tag}`);
  await f.evaluate(() => closeFind());

  /* ---- the overview map draws the frame round its cards (KOB-155) */
  const inked = () => f.evaluate(async () => {
    Overview.toggle(); Overview.toggle();
    await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
    const map = document.getElementById('overviewMap');
    const dots = map.getContext('2d').getImageData(0, 0, map.width, map.height).data;
    let n = 0;
    for (let i = 3; i < dots.length; i += 4) n += dots[i];
    return n;
  });
  await f.evaluate(() => Overview.toggle());
  const withFrame = await inked();
  await shot(`board-frames-overview${tag}`);
  const kept = await f.evaluate(() => { const list = Atlas.board.frames; Atlas.board.frames = []; return JSON.stringify(list); });
  const without = await inked();
  await f.evaluate((list) => { Atlas.board.frames = JSON.parse(list); Overview.toggle(); camera.fit(); }, kept);
  await page.waitForTimeout(400);
  assert.ok(withFrame > without, `the overview map draws no frame: ink ${withFrame} with it, ${without} without`);

  /* ---- Present: the frame is one stop, under its name */
  const want = phone ? 4 : 3;
  assert.equal(await stops(), want, 'Present does not take the frame as one stop');
  await tap(page.getByRole('button', { name: 'Present', exact: true }));
  const bar = f.locator('#presentbar');
  await bar.locator('.pcount').filter({ hasText: `1 / ${want}` }).waitFor();
  await tap(bar.getByRole('button', { name: 'Next card' }));
  await bar.locator('.pcount').filter({ hasText: `2 / ${want}` }).waitFor();
  assert.equal(await bar.locator('.pframe').textContent(), 'The middle', 'the bar does not name the frame being shown');
  const lifted = await f.evaluate(() => [...document.querySelectorAll('#viewport > .card.lift')].map((c) => c.dataset.c).sort());
  assert.deepEqual(lifted, [...members].sort(), 'the stop does not show the frame\'s cards together');
  assert.ok(await f.evaluate(() => !document.querySelector('#frames .frame').classList.contains('unseen')), 'the frame is not shown with its cards');
  await page.waitForTimeout(800);
  await shot(`board-frames-present${tag}`);
  await tap(bar.getByRole('button', { name: /^Stop/ }));
  await page.waitForTimeout(300);

  if (phone) return;

  /* ---- the inspector lists it: renamed there, and Undo puts the name back */
  await f.evaluate(() => Atlas.select(null, null));
  const side = f.locator('#side');
  await f.evaluate(() => { if (document.getElementById('side').classList.contains('hidden')) MENU.inspect(); });
  await side.locator('#tabs').getByRole('button', { name: 'Canvas', exact: true }).click();
  const list = side.getByRole('list', { name: 'Frames' });
  const name = list.getByRole('textbox', { name: 'Name of frame The middle' });
  await name.fill('Opening');
  await name.press('Enter');
  b = await saved((x) => x.frames?.[0]?.name === 'Opening', 'the renamed frame');
  assert.equal(await f.locator('#frames .framename').textContent(), 'Opening', 'the canvas does not show the new name');
  await f.evaluate(() => document.body.focus());
  await page.keyboard.press(`${mod}+z`);
  b = await saved((x) => x.frames?.[0]?.name === 'The middle', 'the name undone');
  await shot('board-frames-inspector');

  /* ---- a third card put in it from the inspector */
  await f.locator('#viewport [data-c="cend"]').click();
  await side.locator('#tabs').getByRole('button', { name: 'Selection', exact: true }).click();
  await side.getByRole('switch', { name: 'In The middle' }).click();
  b = await saved((x) => x.frames?.[0]?.members.length === 3, 'the third card in the frame');
  await page.waitForTimeout(400);
  await shot('board-frames-selection');
  assert.deepEqual((await drawn()).inside, ['cend', 'cone', 'ctwo'], 'the frame does not grow round its new card');
  assert.equal(await stops(), 2, 'Present does not show the bigger frame as one stop');

  /* ---- a download takes the whole frame in, its name too */
  const taken = await f.evaluate(() => {
    const scene = Atlas.exportScene('board');
    const box = frameBox(framesOf()[0]);
    const shown = !!document.querySelector('#frames .frame:not(.out)');
    Atlas.exportDone();
    return shown && scene.x <= box.x && scene.y <= box.y && scene.x + scene.width >= box.x + box.w && scene.y + scene.height >= box.y + box.h;
  });
  assert.ok(taken, 'a download of the board cuts the frame off');

  /* ---- Remove frame: the frame goes, its cards stay */
  await f.evaluate(() => Atlas.select(null, null));
  await side.locator('#tabs').getByRole('button', { name: 'Canvas', exact: true }).click();
  await side.getByRole('button', { name: 'Remove frame The middle' }).click();
  b = await saved((x) => Array.isArray(x.frames) && x.frames.length === 0, 'the removed frame');
  assert.equal(b.cards.length, 4, 'removing the frame took cards with it');
  assert.equal(await f.locator('#frames .frame').count(), 0, 'the removed frame is still drawn');
  assert.equal(await stops(), 4, 'Present still groups the cards of a removed frame');
};

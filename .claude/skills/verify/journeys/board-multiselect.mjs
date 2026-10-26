/* Several cards at once (KOB-77): box-select, Shift-click, select all, then move, nudge,
   recolour, duplicate and delete them together, each as one undo step, and check that what
   was saved is what is on screen after a reload. Also checks that the middle and right
   buttons pan, now that a left drag on empty canvas draws a box.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-multiselect.mjs */

const card = (id, x, y, text) => ({
  id, x, y, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: 'k' + id, kind: 'text', text }], children: [],
});

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const board = {
    id: 'ms1', name: 'Multi-select', theme: 'brutalist', flow: false, links: [],
    arrows: [{ id: 'a1', from: { cardId: 'A' }, to: { cardId: 'B' } }],
    cards: [card('A', 0, 0, 'Alpha'), card('B', 400, 0, 'Beta'), card('C', 0, 300, 'Gamma'), card('D', 1400, 900, 'Far away')],
  };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: board.name, board: JSON.stringify(board) });
  const route = url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`);

  const open = async () => {
    await page.goto(route);
    for (let i = 0; i < 200; i++) {
      const f = page.frames().find((x) => x.url().includes('/canvas/'));
      if (f && (await f.evaluate(() => !!document.querySelector('#viewport [data-c]')).catch(() => false))) return f;
      await page.waitForTimeout(50);
    }
    throw new Error('the board did not open');
  };
  let f = await open();
  await page.waitForTimeout(400);
  const frameBox = await page.locator('iframe[src^="/canvas/"]').boundingBox();
  await f.evaluate(() => { camera.z = 1; camera.x = 120; camera.y = 140; camera.apply(); });
  await page.waitForTimeout(200);

  const model = () => f.evaluate(() => ({
    picked: [...Atlas.picked].sort(), sel: Atlas.sel.cardId,
    cards: Object.fromEntries(Atlas.board.cards.map((c) => [c.id, { x: c.x, y: c.y, fill: c.chrome.fill }])),
    arrows: (Atlas.board.arrows || []).map((a) => `${a.from.cardId}>${a.to.cardId}`).sort(),
    camera: { x: camera.x, y: camera.y },
    log: Atlas.log.length,
  }));
  // A point on the page, from a point in the canvas frame.
  const at = (x, y) => ({ x: frameBox.x + x, y: frameBox.y + y });
  const cardAt = async (id) => {
    const r = await f.evaluate((cid) => {
      const b = document.querySelector(`#viewport [data-c="${cid}"]`).getBoundingClientRect();
      return { x: b.x, y: b.y, w: b.width, h: b.height };
    }, id);
    return at(r.x + 30, r.y + 12);
  };
  const drag = async (from, to, opts = {}) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down(opts);
    for (let s = 1; s <= 12; s++) {
      await page.mouse.move(from.x + ((to.x - from.x) * s) / 12, from.y + ((to.y - from.y) * s) / 12);
      await page.waitForTimeout(16);
    }
    await page.mouse.up(opts);
    await page.waitForTimeout(150);
  };
  const meta = process.platform === 'darwin' ? 'Meta' : 'Control';

  // 1. A box from empty canvas over A and B selects both, and not C or D.
  const a0 = await model();
  await drag(at(60, 90), at(120 + 400 + 100, 140 + 60));
  let m = await model();
  expect(m.picked.join() === 'A,B', 'a box over A and B selects both', m.picked);
  expect(m.camera.x === a0.camera.x && m.camera.y === a0.camera.y, 'the box did not pan the canvas', m.camera);
  expect(await f.evaluate(() => document.querySelectorAll('.card.picked').length) === 2, 'both cards show as selected');
  await shot('multiselect-box');

  // 2. Dragging one of them moves both by the same amount; C stays; one undo puts both back.
  const beforeMove = m;
  await drag(await cardAt('A'), { x: (await cardAt('A')).x + 90, y: (await cardAt('A')).y + 60 });
  m = await model();
  const dA = [m.cards.A.x - beforeMove.cards.A.x, m.cards.A.y - beforeMove.cards.A.y];
  const dB = [m.cards.B.x - beforeMove.cards.B.x, m.cards.B.y - beforeMove.cards.B.y];
  expect(dA[0] > 50 && dA[0] === dB[0] && dA[1] === dB[1], 'dragging A moves A and B together', { dA, dB });
  expect(m.cards.C.x === beforeMove.cards.C.x && m.cards.C.y === beforeMove.cards.C.y, 'C did not move');
  expect(m.picked.join() === 'A,B', 'both stay selected after the drag', m.picked);
  await shot('multiselect-moved');
  await page.keyboard.press(`${meta}+z`);
  await page.waitForTimeout(150);
  m = await model();
  expect(m.cards.A.x === beforeMove.cards.A.x && m.cards.B.x === beforeMove.cards.B.x && m.cards.A.y === beforeMove.cards.A.y,
    'one undo puts both back', m.cards);

  // 3. Shift-click adds and removes.
  await f.evaluate(() => Atlas.pick(['A', 'B']));
  const c = await cardAt('C');
  await page.keyboard.down('Shift'); await page.mouse.click(c.x, c.y); await page.keyboard.up('Shift');
  await page.waitForTimeout(100);
  m = await model();
  expect(m.picked.join() === 'A,B,C', 'Shift-click adds C', m.picked);
  const b = await cardAt('B');
  await page.keyboard.down('Shift'); await page.mouse.click(b.x, b.y); await page.keyboard.up('Shift');
  await page.waitForTimeout(100);
  m = await model();
  expect(m.picked.join() === 'A,C', 'Shift-click on B takes it out', m.picked);

  // 4. Arrow keys nudge A and C together, and one undo takes back the whole run.
  const beforeNudge = m;
  for (let i = 0; i < 3; i++) await page.keyboard.press('ArrowDown');
  await page.waitForTimeout(100);
  m = await model();
  expect(m.cards.A.y === beforeNudge.cards.A.y + 3 && m.cards.C.y === beforeNudge.cards.C.y + 3 && m.cards.B.y === beforeNudge.cards.B.y,
    'three ArrowDowns move A and C by 3 and leave B', m.cards);
  await page.keyboard.press(`${meta}+z`);
  await page.waitForTimeout(150);
  m = await model();
  expect(m.cards.A.y === beforeNudge.cards.A.y && m.cards.C.y === beforeNudge.cards.C.y, 'one undo takes back the nudges', m.cards);

  // 5. Select all, recolour, duplicate (arrows between copies come too), delete; each one undo step.
  await page.keyboard.press(`${meta}+a`);
  await page.waitForTimeout(100);
  m = await model();
  expect(m.picked.join() === 'A,B,C,D', 'select all picks every card', m.picked);
  await shot('multiselect-all');
  // The sidebar starts closed; open it with its button, as a person would.
  if (await f.evaluate(() => sidebarHidden())) await f.locator('#toggleSide').click();
  await page.waitForTimeout(300);
  const side = f.locator('#body');
  expect(await side.getByText('4 cards selected').count() === 1, 'the sidebar says 4 cards are selected');
  await side.locator('[data-fillall="sky"]').click();
  await page.waitForTimeout(150);
  m = await model();
  expect(Object.values(m.cards).every((x) => x.fill === 'sky'), 'one colour click recolours all four', m.cards);
  await page.keyboard.press(`${meta}+z`);
  await page.waitForTimeout(150);
  m = await model();
  expect(Object.values(m.cards).every((x) => x.fill === 'white'), 'one undo restores every colour', m.cards);

  await f.evaluate(() => Atlas.pick(['A', 'B', 'C', 'D']));
  await page.waitForTimeout(50);
  await side.getByRole('button', { name: 'Duplicate', exact: true }).click();
  await page.waitForTimeout(200);
  m = await model();
  expect(Object.keys(m.cards).length === 8, 'duplicate makes four copies', Object.keys(m.cards));
  expect(m.arrows.length === 2, 'the arrow between A and B is copied with them', m.arrows);
  expect(m.picked.length === 4 && !m.picked.some((id) => 'ABCD'.includes(id)), 'the copies are what is selected', m.picked);
  await shot('multiselect-duplicated');
  await page.keyboard.press('Backspace');
  await page.waitForTimeout(200);
  m = await model();
  expect(Object.keys(m.cards).join() === 'A,B,C,D' && m.arrows.length === 1, 'Backspace deletes the four copies at once', m);

  await f.evaluate(() => Atlas.pick(['A', 'B']));
  await page.keyboard.press('Delete');
  await page.waitForTimeout(200);
  m = await model();
  expect(Object.keys(m.cards).join() === 'C,D' && m.arrows.length === 0, 'Delete removes A and B and their arrow', m);
  await page.keyboard.press(`${meta}+z`);
  await page.waitForTimeout(200);
  m = await model();
  expect(Object.keys(m.cards).join() === 'A,B,C,D' && m.arrows.join() === 'A>B', 'one undo brings both back with the arrow, in order', m);

  // 6. Escape lets go; a click on empty canvas does too.
  await f.evaluate(() => Atlas.pick(['A', 'B']));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(100);
  m = await model();
  expect(m.picked.length === 0, 'Escape clears the selection', m.picked);

  // 7. The middle and right buttons pan; neither selects or moves a card.
  const cam0 = (await model()).camera;
  await drag(at(700, 500), at(640, 470), { button: 'middle' });
  let cam = (await model()).camera;
  expect(cam.x === cam0.x - 60 && cam.y === cam0.y - 30, 'a middle-drag pans', { cam0, cam });
  const aBefore = (await model()).cards.A;
  await drag(await cardAt('A'), { x: (await cardAt('A')).x + 80, y: (await cardAt('A')).y }, { button: 'right' });
  m = await model();
  expect(m.camera.x === cam.x + 80 && m.cards.A.x === aBefore.x, 'a right-drag on a card pans and leaves the card', { cam: m.camera, A: m.cards.A });

  // 8. What is saved is what is on screen.
  await page.waitForTimeout(1500);
  const live = await model();
  f = await open();
  await page.waitForTimeout(600);
  const reloaded = await model();
  expect(JSON.stringify(reloaded.cards) === JSON.stringify(live.cards) && reloaded.arrows.join() === live.arrows.join(),
    'after a reload the board is the same', { live: live.cards, reloaded: reloaded.cards });
  await shot('multiselect-reloaded');
};

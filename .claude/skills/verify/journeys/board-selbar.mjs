/* The bar over the selection: it appears above what is selected, every button does what it
   says and undoes, a press on it keeps the caret in the text being written, it follows the
   selection when the camera moves, works from the keyboard, and on a board that cannot be edited
   offers only Comment, to someone who may comment.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-selbar.mjs */

const card = (id, x, y, text) => ({
  id, x, y, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: 'k' + id, kind: 'headline', text }, { id: 'b' + id, kind: 'text', text: `${text} in more words.` }],
  children: [],
});

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const board = {
    id: 'sb1', name: 'Selection bar', flow: false, links: [], arrows: [],
    cards: [card('A', 0, 0, 'Research'), card('B', 420, 0, 'Plan'), card('C', 840, 0, 'Build')],
  };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: board.name, board: JSON.stringify(board) });
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
  let f;
  for (let i = 0; i < 200 && !f; i++) {
    const fr = page.frames().find((x) => x.url().includes('/canvas/'));
    if (fr && (await fr.evaluate(() => !!document.querySelector('#viewport [data-c]')).catch(() => false))) f = fr;
    else await page.waitForTimeout(50);
  }
  if (!f) throw new Error('the board did not open');
  await page.waitForTimeout(400);
  const frameBox = await page.locator('iframe[src^="/canvas/"]').boundingBox();
  await f.evaluate(() => { camera.z = 0.75; camera.x = 100; camera.y = 200; camera.apply(); });
  await page.waitForTimeout(200);

  const at = (x, y) => ({ x: frameBox.x + x, y: frameBox.y + y });
  const rect = (sel) => f.evaluate((s) => {
    const b = document.querySelector(s).getBoundingClientRect();
    return { x: b.x, y: b.y, w: b.width, h: b.height, r: b.right, b: b.bottom };
  }, sel);
  const clickCard = async (id, { shift = false } = {}) => {
    const r = await rect(`#viewport [data-c="${id}"]`);
    const p = at(r.x + r.w - 20, r.y + r.h - 8);   // the padding, not the text
    if (shift) await page.keyboard.down('Shift');
    await page.mouse.click(p.x, p.y);
    if (shift) await page.keyboard.up('Shift');
    await page.waitForTimeout(200);
  };
  const bar = f.locator('#selbar');
  const shown = () => f.evaluate(() => document.getElementById('selbar').classList.contains('on'));
  const press = async (name) => { await bar.getByRole('button', { name, exact: true }).click(); await page.waitForTimeout(200); };
  const model = () => f.evaluate(() => ({
    sel: Atlas.sel, picked: [...Atlas.picked].sort(),
    cards: Object.fromEntries(Atlas.board.cards.map((c) => [c.id, { fill: c.chrome.fill, border: c.chrome.border, sizes: c.components.map((k) => k.textSize || 'm') }])),
    arrows: (Atlas.board.arrows || []).map((a) => `${a.from.cardId}>${a.to.cardId}`).sort(),
  }));
  const meta = process.platform === 'darwin' ? 'Meta' : 'Control';
  const undo = async () => { await f.evaluate(() => document.activeElement?.blur()); await page.keyboard.press(`${meta}+z`); await page.waitForTimeout(200); };

  // 1. Nothing selected, no bar. Select a card, and the bar is just above it, inside the canvas.
  expect(!(await shown()), 'no bar with nothing selected');
  expect(await f.evaluate(() => sidebarHidden()), 'the inspector starts closed');
  await clickCard('A');
  expect((await model()).sel.cardId === 'A', 'clicking the card selects it');
  expect(await shown(), 'the bar shows over a selected card');
  let b = await rect('#selbar'), c = await rect('#viewport [data-c="A"]');
  expect(b.b <= c.y && c.y - b.b < 20, 'the bar sits just above the card', { bar: b, card: c });
  const railEdge = await f.evaluate(() => railInset() + 8);
  expect(Math.abs((b.x + b.w / 2) - (c.x + c.w / 2)) < 2 || Math.abs(b.x - railEdge) < 1, 'the bar is centred on the card, or held clear of the rail', { bar: b, card: c, railEdge });
  expect(await bar.getAttribute('role') === 'toolbar' && await bar.getAttribute('aria-label') === 'Card', 'the bar is a toolbar named for what it acts on');
  await shot('selbar-card');

  // 2. Colour, border, text size: each works on the card and undoes.
  await press('Green');
  let m = await model();
  expect(m.cards.A.fill === 'sage', 'Green colours the card', m.cards.A);
  expect(await bar.getByRole('button', { name: 'Green' }).getAttribute('aria-pressed') === 'true', 'the swatch shows as chosen');
  await undo();
  expect((await model()).cards.A.fill === 'white', 'undo takes the colour back');
  await clickCard('A');
  await press('Border');
  m = await model();
  expect(m.cards.A.border === false && (await bar.getByRole('button', { name: 'Border' }).getAttribute('aria-pressed')) === 'false', 'Border takes the border off, and shows it', m.cards.A);
  await press('Border');
  expect((await model()).cards.A.border === true, 'Border again puts it back');
  await press('Large text');
  m = await model();
  expect(m.cards.A.sizes.join() === 'l,l', 'Large text sizes every part of the card', m.cards.A);
  await press('Medium text');
  expect((await model()).cards.A.sizes.join() === 'm,m', 'Medium text puts it back');

  // 3. Writing: the bar keeps the caret, and sizes only the part being written.
  const text = await rect('#viewport [data-k="bA"]');
  const tp = at(text.x + 20, text.y + text.h / 2);
  await page.mouse.click(tp.x, tp.y);
  await page.waitForTimeout(250);
  const editing = () => f.evaluate(() => !!document.activeElement?.closest?.('[data-k="bA"]') && document.activeElement.isContentEditable);
  expect(await editing(), 'clicking the text of the selected card starts writing in it');
  expect(await bar.getByRole('group', { name: 'Text size of this part' }).count() === 1, 'while writing, the size is for this part');
  await press('Small text');
  m = await model();
  expect(m.cards.A.sizes.join() === 'm,s', 'Small text sizes only the part being written', m.cards.A);
  expect(await editing(), 'the caret is still in the text after pressing the bar');
  await page.keyboard.type(' Still typing');
  await page.waitForTimeout(200);
  await f.evaluate(() => document.activeElement.blur());
  await page.waitForTimeout(300);
  const typed = await f.evaluate(() => Atlas.component('A', 'bA').text);
  expect(typed.includes(' Still typing'), 'typing after the bar lands in the text', typed);

  // 4. Several cards: connect them in order, duplicate them, delete them; each one undo step.
  await clickCard('A');
  await clickCard('B', { shift: true });
  await clickCard('C', { shift: true });
  m = await model();
  expect(m.picked.join() === 'A,B,C', 'Shift-click picks three cards', m.picked);
  expect(await bar.getAttribute('aria-label') === '3 cards', 'the bar is for the three cards');
  b = await rect('#selbar');
  const a = await rect('#viewport [data-c="A"]'), cc = await rect('#viewport [data-c="C"]');
  expect(Math.abs((b.x + b.w / 2) - (a.x + cc.r) / 2) < 2, 'the bar is centred over the whole selection');
  await shot('selbar-many');
  await press('Connect in order');
  m = await model();
  expect(m.arrows.join() === 'A>B,B>C', 'Connect in order joins them left to right', m.arrows);
  expect(await bar.getByRole('button', { name: 'Connect in order' }).count() === 0, 'with them all joined, Connect in order goes');
  await undo();
  expect((await model()).arrows.length === 0, 'one undo takes both arrows away');
  await f.evaluate(() => Atlas.pick(['A', 'B', 'C']));
  await page.waitForTimeout(150);
  await press('Duplicate 3 cards');
  m = await model();
  const copies = m.picked.filter((id) => !'ABC'.includes(id));
  expect(Object.keys(m.cards).length === 6 && copies.length === 3, 'Duplicate makes three copies and selects them', m.picked);
  await press('Delete 3 cards');
  m = await model();
  expect(Object.keys(m.cards).join() === 'A,B,C' && !(await shown()), 'Delete removes the copies and the bar goes', Object.keys(m.cards));

  // 5. An arrow: reverse it, delete it.
  await f.evaluate(() => Atlas.apply({ type: 'createArrow', arrow: { id: 'w1', from: { cardId: 'A' }, to: { cardId: 'B' } } }));
  await f.evaluate(() => { Atlas.sel = { cardId: null, cmpId: null, arrowId: 'w1' }; Atlas.emit(); });
  await page.waitForTimeout(250);
  expect(await shown() && await bar.getAttribute('aria-label') === 'Arrow', 'selecting an arrow shows the arrow bar');
  await press('Reverse arrow');
  m = await model();
  expect(m.arrows.join() === 'B>A' && (await shown()), 'Reverse arrow turns it round and keeps it selected', m.arrows);
  await press('Delete arrow');
  expect((await model()).arrows.length === 0, 'Delete arrow removes it');

  // 6. The inspector, from the bar.
  await clickCard('B');
  await press('Open the inspector');
  expect(!(await f.evaluate(() => sidebarHidden())) && (await f.evaluate(() => document.querySelector('#tabs [aria-selected="true"]').dataset.tab)) === 'selection',
    'the bar opens the inspector on the card');
  b = await rect('#selbar');
  const side = await rect('#side');
  expect(b.r <= side.x, 'the bar stays clear of the inspector');
  await press('Close the inspector');
  expect(await f.evaluate(() => sidebarHidden()), 'and closes it again');

  // 7. The camera moves: the bar steps aside while it moves, and comes back over the card.
  const stage = await rect('#stage');
  const mid = at(stage.w / 2, stage.h / 2 + 150);
  await page.mouse.move(mid.x, mid.y);
  await page.mouse.wheel(0, 120);
  await page.waitForTimeout(40);
  expect(!(await shown()), 'the bar steps aside while the board scrolls');
  await page.waitForTimeout(400);
  expect(await shown(), 'and comes back when it stops');
  b = await rect('#selbar'); c = await rect('#viewport [data-c="B"]');
  expect(b.b <= c.y && c.y - b.b < 20 && Math.abs((b.x + b.w / 2) - (c.x + c.w / 2)) < 2, 'over the card where it now is', { bar: b, card: c });
  await f.evaluate(() => MENU.zoomIn());
  await page.waitForTimeout(250);
  b = await rect('#selbar'); c = await rect('#viewport [data-c="B"]');
  expect(Math.abs((b.x + b.w / 2) - (c.x + c.w / 2)) < 2, 'zooming from the keyboard moves the bar with the card', { bar: b, card: c });
  await f.evaluate(() => { camera.z = 0.75; camera.x = 100; camera.y = 200; camera.apply(); });
  await page.waitForTimeout(200);

  // 8. The keyboard: Enter presses the focused button and nothing else; Escape lets go.
  await bar.getByRole('button', { name: 'Blue' }).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  m = await model();
  expect(m.cards.B.fill === 'sky' && !(await editing()) && !(await f.evaluate(() => document.activeElement?.isContentEditable)), 'Enter on a swatch colours the card and does not start writing', m.cards.B);
  expect(await f.evaluate(() => document.activeElement?.getAttribute('aria-label')) === 'Blue', 'the focus stays on the swatch');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  expect((await model()).sel.cardId === null && !(await shown()), 'Escape lets go of the card and the bar goes');

  // 9. Dark mode looks right. On a board that cannot be edited there is no bar for someone who may only look,
  // and only Comment and the zoom for someone who may comment (KOB-107).
  await f.evaluate(() => { document.documentElement.classList.add('dark'); Atlas.select('C'); });
  await page.waitForTimeout(300);
  await shot('selbar-dark');
  await f.evaluate(() => { document.documentElement.classList.remove('dark'); setReadonly(true); Talk.canComment = false; Atlas.select('A'); Selbar.update(); });
  await page.waitForTimeout(200);
  expect(!(await shown()), 'no bar on a board you can only view');
  await f.evaluate(() => { Talk.canComment = true; Selbar.update(); });
  await page.waitForTimeout(200);
  const names = await bar.getByRole('button').evaluateAll((els) => els.map((el) => el.getAttribute('aria-label') || el.textContent.trim()));
  expect(await shown() && names.includes('Comment on this card') && !names.some((n) => /delete|colour|blue|duplicate/i.test(n)), 'someone who may comment gets Comment and nothing that edits', names);
};

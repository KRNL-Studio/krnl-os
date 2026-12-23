/* The usability fixes from the Boards audit (KOB-112), each checked the way a person meets it:
   history and undo after a reload, a view-only board, links, the accordion body, fixed-height
   cards, the arrow panel, keyboard use of buttons, Enter in a list, a highlighted selection
   across a redraw, layout with an arrow loop, Tidy and resize undo, group drags, dragging a
   part, zooming out, and a tap on a board link.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-fixes.mjs */

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

const card = (id, x, y, components, extra = {}) => ({
  id, x, y, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' }, components, children: [], ...extra,
});
const text = (id, t) => ({ id, kind: 'text', text: t });

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const meta = process.platform === 'darwin' ? 'Meta' : 'Control';
  const make = (board) => rpc('mutation', 'boards:create', { workspaceId, projectId, name: board.name, board: JSON.stringify(board) });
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
  const open = async (boardId) => {
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
    return frame();
  };
  const at = async (f, sel, fx = 0.5, fy = 0.5) => {
    const box = await page.locator('iframe[src^="/canvas/"]').boundingBox();
    const r = await f.evaluate((s) => { const b = document.querySelector(s).getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, h: b.height }; }, sel);
    return { x: box.x + r.x + r.w * fx, y: box.y + r.y + r.h * fy };
  };
  const drag = async (from, to) => {
    await page.mouse.move(from.x, from.y);
    await page.mouse.down();
    for (let i = 1; i <= 12; i++) await page.mouse.move(from.x + ((to.x - from.x) * i) / 12, from.y + ((to.y - from.y) * i) / 12);
    await page.mouse.up();
    await page.waitForTimeout(300);
  };
  const places = (f) => f.evaluate(() => Object.fromEntries(Atlas.board.cards.map((c) => [c.id, [c.x, c.y]])));
  const overlaps = (f) => f.evaluate(() => {
    const cs = Atlas.board.cards, out = [];
    for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
      const a = cs[i], b = cs[j];
      if (a.x < b.x + b._w && a.x + a._w > b.x && a.y < b.y + b._h && a.y + a._h > b.y) out.push(`${a.id}/${b.id}`);
    }
    return out;
  });

  const other = await make({ id: 'fx0', name: 'Linked plan', links: [], arrows: [], cards: [card('Z', 0, 0, [text('kz', 'The other board')])] });
  // A board link names the board by its key.
  const otherKey = (await rpc('query', 'boards:list', { workspaceId, projectId })).boards.find((b) => b._id === other).key;
  const boardId = await make({
    id: 'fx1', name: 'Fixes', flow: false, links: [], arrows: [{ id: 'w1', from: { cardId: 'A' }, to: { cardId: 'B' } }],
    cards: [
      card('A', 0, 0, [text('ka', 'First idea')]),
      card('B', 420, 0, [{ id: 'kl', kind: 'checklist', items: ['alpha beta'], done: [false] }]),
      card('C', 0, 300, [{ id: 'kc', kind: 'accordion', text: 'Reveal', body: 'Hidden words', open: true },
        { id: 'kk', kind: 'link', url: '', title: '', host: '' }]),
      card('D', 420, 300, [text('p1', 'One'), text('p2', 'Two'), text('p3', 'Three')]),
      card('E', 840, 0, [text('ke', 'Fixed height')], { height: { mode: 'fixed', value: 140 } }),
      card('G', 840, 300, [{ id: 'kg', kind: 'board', boardId: otherKey, boardName: 'Linked plan' }]),
    ],
  });
  let f = await open(boardId);

  // 1. History and undo survive a reload, and a change made of parts is still one step.
  await f.evaluate(() => Atlas.apply({ type: 'batch', ops: [
    { type: 'setChrome', cardId: 'A', patch: { fill: 'sage' } },
    { type: 'setChrome', cardId: 'D', patch: { fill: 'sage' } },
  ] }, { label: 'Colour' }));
  // A part set to Large (its text size is a field that undo removes), and a change undone.
  await f.evaluate(() => Atlas.apply({ type: 'patchComponent', cardId: 'A', cmpId: 'ka', patch: { textSize: 'l' } }, { label: 'Text size' }));
  await f.evaluate(() => { Atlas.apply({ type: 'setChrome', cardId: 'G', patch: { fill: 'rose' } }, { label: 'Rose' }); Atlas.undo(); });
  // The snapshot is saved 1.5s after the last change, once the server has confirmed it.
  let saved;
  for (let i = 0; i < 40; i++) {
    saved = await rpc('query', 'boards:load', { boardId });
    if (saved.snapshotAt > 0 && JSON.parse(saved.board).cards.find((c) => c.id === 'A').chrome.fill === 'sage') break;
    await page.waitForTimeout(250);
  }
  expect(saved.snapshotAt > 0 && JSON.parse(saved.board).cards.find((c) => c.id === 'A').chrome.fill === 'sage', 'the colour is in the saved snapshot');
  f = await open(boardId);
  const log = await f.evaluate(() => Atlas.log.map((e) => e.label));
  expect(log.filter((l) => l === 'Colour').length === 1, 'after a reload the History tab still has the change, once', log);
  expect(log.at(-1) === 'Text size' && !log.some((l) => l.includes('Rose')), 'a change undone before the reload stays undone', log);
  await f.evaluate(() => Atlas.undo());
  await page.waitForTimeout(300);
  expect(await f.evaluate(() => Atlas.component('A', 'ka').textSize) === undefined, 'undo after a reload takes the text size off again');
  await f.evaluate(() => Atlas.undo());
  await page.waitForTimeout(300);
  const fills = await f.evaluate(() => [Atlas.card('A').chrome.fill, Atlas.card('D').chrome.fill]);
  expect(fills.join() === 'white,white', 'and one undo still takes both parts back', fills);
  await f.evaluate(() => { Atlas.redo(); Atlas.redo(); });

  // 2. A view-only board: no undo, no writing, no editing handles.
  await f.evaluate(() => { Atlas.select('A', null); setReadonly(true); });
  await page.waitForTimeout(200);
  const ro = await f.evaluate(() => ({
    undo: Atlas.undo(), fill: Atlas.card('A').chrome.fill,
    editable: document.querySelectorAll('#viewport [data-c="A"] [contenteditable]').length,
    adder: getComputedStyle(document.querySelector('#viewport [data-c="A"] .adder') || document.body).display,
  }));
  expect(ro.undo === false && ro.fill === 'sage', 'undo does nothing on a view-only board', ro);
  expect(ro.editable === 0, 'nothing on a selected card can be typed into', ro);
  const reverted = await f.evaluate(() => { Atlas.revertTo(0); return Atlas.card('A').chrome.fill; });
  expect(reverted === 'sage', 'History revert on a view-only board changes nothing (and returns)');
  await f.evaluate(() => setReadonly(false));
  await page.waitForTimeout(200);

  // 3. A link part asks for its address; Enter sets it, and the preview opens it.
  await f.evaluate(() => Atlas.select('C', null));
  await page.waitForTimeout(200);
  const input = f.locator('#viewport [data-c="C"] input.urlin');
  expect(await input.count() === 1, 'an empty link part has an address field');
  await input.fill('example.com/plan');
  await input.press('Enter');
  for (let i = 0; i < 60 && !(await f.evaluate(() => Atlas.component('C', 'kk').url)); i++) await page.waitForTimeout(100);
  const link = await f.evaluate(() => ({ url: Atlas.component('C', 'kk').url, href: document.querySelector('#viewport [data-c="C"] a.openlink')?.getAttribute('href') }));
  expect(link.url === 'https://example.com/plan' && link.href === link.url, 'Enter sets the address and the preview links to it', link);

  // 4. The accordion's body can be written in.
  expect(await f.evaluate(() => document.querySelector('#viewport [data-c="C"] [data-k="kc"] [data-edit="body"]')?.hasAttribute('contenteditable')), 'the accordion body is editable');

  // 5. A fixed-height card keeps its "add a part" row when selected.
  await f.evaluate(() => Atlas.select('E', null));
  await page.waitForTimeout(200);
  const fixed = await f.evaluate(() => {
    const el = document.querySelector('#viewport [data-c="E"]'), add = el.querySelector(':scope > .adder');
    const a = add?.getBoundingClientRect(), b = el.getBoundingClientRect();
    return { body: !!el.querySelector(':scope > .cbody'), adder: !!a && a.height > 0 && a.top >= b.bottom - 1, overflow: getComputedStyle(el).overflow };
  });
  expect(fixed.body && fixed.adder && fixed.overflow === 'visible', 'the content clips inside, the add row shows below', fixed);
  await f.evaluate(() => Atlas.apply({ type: 'patchComponent', cardId: 'E', cmpId: 'ke', patch: { text: 'Fixed height, with a great deal more to say than fits. '.repeat(6) } }));
  await page.waitForTimeout(300);
  const clip = await f.evaluate(() => {
    const el = document.querySelector('#viewport [data-c="E"]');
    return { clipped: el.classList.contains('clipped'), h: Math.round(el.getBoundingClientRect().height / camera.z) };
  });
  expect(clip.clipped && Math.abs(clip.h - 140) < 3, 'long text is clipped at the fixed height, and says so', clip);
  await f.evaluate(() => Atlas.undo());
  await shot('fixes-fixed-height');

  // 6. Selecting an arrow: the inspector says so and can reverse or delete it.
  await f.evaluate(() => { Atlas.sel = { cardId: null, cmpId: null, arrowId: 'w1' }; Atlas.picked.clear(); Atlas.emit(); MENU.inspect(); });
  await page.waitForTimeout(200);
  const side = f.locator('#body');
  expect(await side.getByRole('button', { name: 'Reverse', exact: true }).count() === 1, 'the inspector shows the arrow with Reverse');
  await side.getByRole('button', { name: 'Reverse', exact: true }).click();
  await page.waitForTimeout(200);
  const arrows = await f.evaluate(() => Atlas.board.arrows.map((a) => `${a.from.cardId}>${a.to.cardId}`));
  expect(arrows.length === 1 && arrows[0] === 'B>A', 'Reverse turns the arrow round', arrows);
  await f.evaluate(() => { Atlas.undo(); MENU.inspect(); });
  await shot('fixes-arrow-panel');

  // 7. Keys on a focused button press it; they do not start writing in the card.
  await f.evaluate(() => Atlas.select('B', null));
  await page.waitForTimeout(200);
  await f.locator('#selbar').getByRole('button', { name: 'Border', exact: true }).focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  const kb = await f.evaluate(() => ({ border: Atlas.card('B').chrome.border, writing: !!document.activeElement?.isContentEditable }));
  expect(kb.border === false && !kb.writing, 'Enter on the bar\'s Border button toggles the border', kb);
  await f.evaluate(() => Atlas.undo());

  // 8. A tick on a card works from the keyboard.
  await f.evaluate(() => Atlas.select('B', null));
  await page.waitForTimeout(200);
  await f.locator('#viewport [data-c="B"] [data-tick]').first().focus();
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  expect(await f.evaluate(() => Atlas.component('B', 'kl').done[0]) === true, 'Enter on a checklist tick ticks it');
  await f.evaluate(() => Atlas.undo());

  // 9. Enter in a list line splits it at the caret.
  await f.evaluate(() => {
    Atlas.select('B', 'kl');
  });
  await page.waitForTimeout(200);
  await f.evaluate(() => {
    const el = document.querySelector('#viewport [data-c="B"] [data-edit="items.0"]');
    el.focus();
    const r = document.createRange(); r.setStart(el.firstChild, 6); r.collapse(true);
    getSelection().removeAllRanges(); getSelection().addRange(r);
  });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  const items = await f.evaluate(() => Atlas.component('B', 'kl').items);
  expect(items.length === 2 && items[0].trim() === 'alpha' && items[1] === 'beta', 'the words after the caret start the next line', items);
  await page.keyboard.type('X');
  await page.waitForTimeout(1500);
  expect((await f.evaluate(() => Atlas.component('B', 'kl').items))[1].startsWith('X'), 'the caret is at the start of the new line');
  await f.evaluate(() => { document.activeElement?.blur(); commitEdit(); Atlas.settleRun(); });

  // 10. A highlighted word stays highlighted while someone else changes another card.
  await f.evaluate(() => Atlas.select('A', 'ka'));
  await page.waitForTimeout(200);
  await f.evaluate(() => {
    const el = document.querySelector('#viewport [data-c="A"] [data-edit="text"]');
    el.focus();
    const r = document.createRange(); r.setStart(el.firstChild, 0); r.setEnd(el.firstChild, 5);
    getSelection().removeAllRanges(); getSelection().addRange(r);
    Atlas.receive([{ hid: 'remote1', label: 'Colour', t: Date.now(), by: 'Ana', op: { type: 'setChrome', cardId: 'D', patch: { fill: 'sky' } }, inv: { type: 'setChrome', cardId: 'D', patch: { fill: 'white' } } }]);
  });
  await page.waitForTimeout(200);
  expect(await f.evaluate(() => getSelection().toString()) === 'First', 'the highlighted word is still highlighted');
  await f.evaluate(() => { document.activeElement?.blur(); Atlas.select(null); });

  // 10b. Two people change the same words at once; the server puts theirs first. Undo takes ours
  //      off (back to theirs) and leaves theirs alone: Undo is only ever your own (KOB-101).
  for (let i = 0; i < 40 && (await f.evaluate(() => Atlas.unconfirmed())); i++) await page.waitForTimeout(100);
  const order = await f.evaluate(() => {
    Atlas.apply({ type: 'patchComponent', cardId: 'A', cmpId: 'ka', patch: { text: 'Ours' } }, { label: 'Ours' });
    const hid = [...Atlas.ownHist.keys()].pop();
    Atlas.receive([
      { hid: 'theirs1', label: 'Theirs', t: Date.now(), by: 'Ana', op: { type: 'patchComponent', cardId: 'A', cmpId: 'ka', patch: { text: 'Theirs' } }, inv: { type: 'patchComponent', cardId: 'A', cmpId: 'ka', patch: { text: 'First idea' } } },
      { hid, label: 'Ours', t: Date.now(), by: 'Verify Owner', op: { type: 'patchComponent', cardId: 'A', cmpId: 'ka', patch: { text: 'Ours' } }, inv: { type: 'patchComponent', cardId: 'A', cmpId: 'ka', patch: { text: 'First idea' } } },
    ]);
    const text = () => Atlas.component('A', 'ka').text;
    const out = [text()];
    Atlas.undo(); out.push(text());
    out.push(Atlas.log.find((x) => x.label === 'Theirs')?.theirs ? 'theirs kept' : 'theirs undoable');
    return out;
  });
  expect(order.join() === 'Ours,Theirs,theirs kept', 'undo takes back our edit in the server\'s order, and not theirs', order);

  // 11. Dragging a part down one place lands it there.
  await f.evaluate(() => Atlas.select('D', null));
  await page.waitForTimeout(200);
  await page.locator('iframe[src^="/canvas/"]').hover();
  await f.locator('#viewport [data-c="D"] [data-k="p1"]').hover();
  const from = await at(f, '#viewport [data-c="D"] [data-dragcmp="p1"]');
  const to = await at(f, '#viewport [data-c="D"] [data-k="p3"]', 0.5, 0.2);
  await drag(from, to);
  const parts = await f.evaluate(() => Atlas.card('D').components.map((k) => k.id));
  expect(parts.join() === 'p2,p1,p3', 'One dropped between Two and Three lands there', parts);

  // 12. Resize undo puts a fixed height back, not hug.
  await f.evaluate(() => Atlas.select('E', null));
  await page.waitForTimeout(200);
  // Above the middle: the connect dot sits on the middle of the edge.
  const edge = await at(f, '#viewport [data-c="E"] [data-rz="e"]', 0.5, 0.15);
  await drag(edge, { x: edge.x + 80, y: edge.y });
  const grown = await f.evaluate(() => Atlas.card('E').width.value);
  await f.evaluate(() => Atlas.undo());
  await page.waitForTimeout(200);
  const sized = await f.evaluate(() => ({ width: Atlas.card('E').width, height: Atlas.card('E').height }));
  expect(grown > 300 && sized.width.value === 300 && sized.height.mode === 'fixed' && sized.height.value === 140, 'undoing a resize keeps the fixed height', { grown, sized });

  // 13. Below 15% (where Fit leaves a big board), zoom out no longer jumps in to 15%.
  const z = await f.evaluate(() => { camera.z = 0.05; camera.apply(); MENU.zoomOut(); return camera.z; });
  expect(z === 0.05, 'zoom out at 5% stays at 5%', z);
  await f.evaluate(() => camera.fit());

  // 14. Tidy is one undo step that puts every card back.
  await f.evaluate(() => Atlas.select(null));
  const before = await places(f);
  await f.evaluate(() => MENU.tidy());
  await page.waitForTimeout(400);
  const tidied = await places(f);
  expect(JSON.stringify(tidied) !== JSON.stringify(before), 'Tidy moved the cards');
  await f.evaluate(() => Atlas.undo());
  await page.waitForTimeout(400);
  expect(JSON.stringify(await places(f)) === JSON.stringify(before), 'undo puts every card back where it was', { before, after: await places(f) });

  // 15. A tap on a board link (as on a phone) opens that board.
  await f.evaluate(() => openTapped(document.querySelector('#viewport [data-goboard]')));
  await page.waitForURL((u) => u.pathname.endsWith(`/boards/${other}`), { timeout: 5000 });
  expect(true, 'a tap on a board link opens the linked board');

  // 16. Layout on, with an arrow loop: edits do not creep the diagram along.
  const loopId = await make({
    id: 'fx2', name: 'Loop', flow: true, links: [],
    arrows: [{ id: 'l1', from: { cardId: 'P' }, to: { cardId: 'Q' } }, { id: 'l2', from: { cardId: 'Q' }, to: { cardId: 'P' } }],
    cards: [card('P', 0, 0, [text('kp', 'Plan')]), card('Q', 420, 0, [text('kq', 'Check')])],
  });
  f = await open(loopId);
  const first = await places(f);
  for (const fill of ['sage', 'sky', 'rose']) {
    await f.evaluate((x) => Atlas.apply({ type: 'setChrome', cardId: 'P', patch: { fill: x } }), fill);
    await page.waitForTimeout(150);
  }
  expect(JSON.stringify(await places(f)) === JSON.stringify(first), 'the loop stays put through edits', { first, now: await places(f) });

  // A loop with a branch running into it, which centring used to sink on every pass.
  const branchId = await make({
    id: 'fx4', name: 'Loop with a branch', flow: true, links: [],
    arrows: [['A', 'B'], ['E', 'D'], ['B', 'C'], ['C', 'D'], ['D', 'A']].map(([a, b], i) => ({ id: 'r' + i, from: { cardId: a }, to: { cardId: b } })),
    cards: ['A', 'E', 'B', 'C', 'D'].map((id, i) => card(id, i * 400, 0, [text('k' + id, 'Step ' + id)])),
  });
  f = await open(branchId);
  const settled = await places(f);
  for (const fill of ['sage', 'sky', 'rose']) {
    await f.evaluate((x) => Atlas.apply({ type: 'setChrome', cardId: 'C', patch: { fill: x } }), fill);
    await page.waitForTimeout(150);
  }
  expect(JSON.stringify(await places(f)) === JSON.stringify(settled), 'a loop with a branch into it stays put too', { settled, now: await places(f) });

  // 17. On a board that asks for it ("Dragging pushes cards aside"), two cards dragged together push the card they
  // land on aside. By default a drag moves only the cards picked (KOB-82, journeys/boards-drag.mjs).
  const groupId = await make({
    id: 'fx3', name: 'Group', flow: false, push: true, links: [], arrows: [],
    cards: [card('M', 0, 0, [text('km', 'One')]), card('N', 0, 200, [text('kn', 'Two')]), card('O', 700, 20, [text('ko', 'Three')])],
  });
  f = await open(groupId);
  await f.evaluate(() => { camera.z = 0.75; camera.x = 120; camera.y = 120; camera.apply(); Atlas.pick(['M', 'N']); });
  await page.waitForTimeout(300);
  const grab = await at(f, '#viewport [data-c="M"]', 0.9, 0.9);
  await drag(grab, { x: grab.x + 0.75 * 600, y: grab.y });
  const o = await f.evaluate(() => [Atlas.card('O').x, Atlas.card('O').y]);
  expect(o[0] !== 700 || o[1] !== 20, 'the card in the way moved', o);
  expect((await overlaps(f)).length === 0, 'nothing overlaps after the group lands', await overlaps(f));
  await f.evaluate(() => Atlas.undo());
  await page.waitForTimeout(300);
  const back = await places(f);
  expect(back.O[0] === 700 && back.O[1] === 20 && back.M[0] === 0, 'one undo puts the group and the pushed card back', back);

  await shot('fixes-group-push');
};

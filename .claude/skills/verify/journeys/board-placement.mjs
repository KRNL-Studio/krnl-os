/* Where cards go when nobody placed them, and what growth does (found by the agent audit for
   KOB-112). New cards an agent adds to an arranged board are set below it and the cards already
   there do not move; Tidy spaces columns by their widest card, so wide cards never overlap; a
   loose note that grows pushes the loose note under it down instead of covering it.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-placement.mjs */

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

const card = (id, x, y, text, width = 300) => ({
  id, x, y, width: { mode: 'fixed', value: width }, height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: 'k' + id, kind: 'text', text }], children: [],
});
const unplaced = (id, text, width = 300) => {
  const c = card(id, 0, 0, text, width);
  delete c.x; delete c.y;
  return c;
};

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const open = async (board) => {
    const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: board.name, board: JSON.stringify(board) });
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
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
  const overlaps = (f) => f.evaluate(() => {
    const cs = Atlas.board.cards, out = [];
    for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
      const a = cs[i], b = cs[j];
      if (a.x < b.x + b._w && a.x + a._w > b.x && a.y < b.y + b._h && a.y + a._h > b.y) out.push(`${a.id}/${b.id}`);
    }
    return out;
  });
  const places = (f) => f.evaluate(() => Object.fromEntries(Atlas.board.cards.map((c) => [c.id, [c.x, c.y]])));

  // 1. Layout off: new unplaced cards go below, the arranged ones stay put.
  let f = await open({ id: 'pl1', name: 'Arranged by hand', flow: false, links: [], arrows: [],
    cards: [card('A', 700, 40, 'Top right'), card('B', 0, 300, 'Lower left'), card('C', 360, 0, 'Middle')] });
  const before = await places(f);
  await f.evaluate(() => {
    const mk = (id, text) => ({ id, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
      chrome: { background: true, border: true, fill: 'sky' }, components: [{ id: 'k' + id, kind: 'text', text }], children: [] });
    Atlas.apply({ type: 'batch', ops: [
      { type: 'createCard', parentId: null, card: mk('N1', 'First new idea') },
      { type: 'createCard', parentId: null, card: mk('N2', 'Second new idea') },
      { type: 'createArrow', arrow: { id: 'w1', from: { cardId: 'N1' }, to: { cardId: 'N2' } } },
    ] }, { by: 'agent' });
  });
  await page.waitForTimeout(500);
  const after = await places(f);
  expect(['A', 'B', 'C'].every((id) => after[id][0] === before[id][0] && after[id][1] === before[id][1]), 'the cards already placed did not move', { before, after });
  const bottom = await f.evaluate(() => Math.max(...['A', 'B', 'C'].map((id) => { const c = Atlas.card(id); return c.y + c._h; })));
  expect(after.N1[1] > bottom && after.N2[1] > bottom, 'the new cards are below the board', { after, bottom });
  expect(after.N1[0] < after.N2[0], 'and laid out along their arrow', after);
  expect((await overlaps(f)).length === 0, 'nothing overlaps', await overlaps(f));
  await shot('placement-added');

  // 2. Tidy with wide cards: columns as wide as their cards.
  f = await open({ id: 'pl2', name: 'Wide cards', flow: false, links: [],
    arrows: [{ id: 'a1', from: { cardId: 'W1' }, to: { cardId: 'W2' } }, { id: 'a2', from: { cardId: 'W2' }, to: { cardId: 'W3' } }],
    cards: [unplaced('W1', 'A wide card about the first step', 760), unplaced('W2', 'Another wide one', 760), unplaced('W3', 'Narrow', 240)] });
  expect((await overlaps(f)).length === 0, 'wide cards laid out by arrows do not overlap', await places(f));
  await f.evaluate(() => MENU.tidy());
  await page.waitForTimeout(500);
  expect((await overlaps(f)).length === 0, 'nor after Tidy', await places(f));
  await shot('placement-wide');

  // 3. Layout on: a loose note that grows pushes the loose note under it down.
  f = await open({ id: 'pl3', name: 'Loose notes', flow: true, links: [],
    arrows: [{ id: 'a1', from: { cardId: 'F1' }, to: { cardId: 'F2' } }],
    cards: [card('F1', 0, 0, 'Flow one'), card('F2', 420, 0, 'Flow two'), card('L1', -500, 0, 'Loose above'), card('L2', -500, 120, 'Loose below')] });
  const l2Before = (await places(f)).L2[1];
  await f.evaluate(() => {
    Atlas.apply({ type: 'patchComponent', cardId: 'L1', cmpId: 'kL1',
      patch: { text: 'Loose above, now with a great deal more to say. '.repeat(8) } });
  });
  await page.waitForTimeout(500);
  const p = await places(f);
  expect(p.L2[1] > l2Before, 'the loose note below moved down', { before: l2Before, after: p.L2 });
  expect((await overlaps(f)).length === 0, 'the grown note covers nothing', await overlaps(f));
  await f.evaluate(() => Atlas.undo());
  await page.waitForTimeout(400);
  expect((await overlaps(f)).length === 0, 'after undo nothing overlaps either', await overlaps(f));
  await shot('placement-loose');
};

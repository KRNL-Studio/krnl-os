import assert from 'node:assert/strict';

/* Two browser pages on one board, as two tabs of one person (or two people) would be (KOB-33).
   1. Both add words to the same card's text within a second, three times (KOB-101). Each page, and
      a third that opens afterwards from the stored board, must show both pages' words every time.
      Then one writes at the start and the other at the end, and Undo in each page takes out only
      that page's words.
   2. Both press "Note" at once, so each makes a card in the same place. No two cards may overlap
      in either page, nor in a third that replays the stored board.
   3. The card's "Add component" list does not offer "HTML widget", which the web cannot show.
   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-converge.mjs */
const card = (id, x, y, text) => ({
  id, x, y,
  width: { mode: 'fixed', value: 380 },
  height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: 'k1', kind: 'text', text }],
  children: [],
});

export default async ({ page, url, state, settle, shot, rpc }) => {
  assert.equal(state.preview, false, 'needs the real local app');
  // Every step runs, so one run says everything that is wrong; the journey fails at the end.
  const problems = [];
  const check = (ok, message) => ok || problems.push(message);
  const { workspaceId, projectId } = state.ids;
  const seed = { id: 'bconv', name: 'Converge', theme: 'brutalist', links: [], arrows: [], cards: [card('cardA', 0, 0, 'Original text')] };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Converge', board: JSON.stringify(seed) });
  const route = url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`);

  const pageA = page;
  const pageB = await page.context().newPage();
  const frameOf = (p) => p.frames().find((f) => f.url().includes('/canvas/'));
  const open = async (p) => {
    await p.goto(route);
    await p.waitForFunction(() => document.querySelector('iframe[src^="/canvas/"]'), null, { timeout: 30_000 });
    for (let i = 0; i < 60; i++) {
      const f = frameOf(p);
      if (f && (await f.evaluate(() => !!(window.Atlas && Atlas.board && Atlas.board.cards.length)).catch(() => false))) return f;
      await p.waitForTimeout(500);
    }
    throw new Error('the canvas did not open');
  };
  await open(pageA);
  await open(pageB);
  const other = (p) => (p === pageA ? pageB : pageA);

  // Every call both pages make from here until the typing is done, by name (KOB-158).
  const calls = {};
  const count = (request) => {
    if (!request.url().endsWith('/api/rpc')) return;
    for (const c of JSON.parse(request.postData() ?? '{}').calls ?? []) calls[c.path] = (calls[c.path] ?? 0) + 1;
  };
  pageA.on('request', count);
  pageB.on('request', count);

  /** What a page shows and holds: the card's text, what it still owes the server, and every card's place. */
  const look = async (p) =>
    frameOf(p).evaluate(() => ({
      text: Atlas.component('cardA', 'k1')?.text,
      shown: document.querySelector('[data-c="cardA"] [data-k="k1"] [data-edit="text"]')?.innerText,
      unconfirmed: Atlas.unconfirmed(),
      cursor: Atlas.cursor,
      cards: Atlas.board.cards.map((c) => ({ id: c.id, x: c.x, y: c.y })),
      rects: [...document.querySelectorAll('#viewport [data-c]')].map((el) => {
        const r = el.getBoundingClientRect();
        return { id: el.dataset.c, l: Math.round(r.left), t: Math.round(r.top), r: Math.round(r.right), b: Math.round(r.bottom) };
      }),
    }));
  /** Opens the board in a page of its own, up to all that `seen` has. A page shows the stored copy first, and what came after it a moment later. */
  const openAfter = async (p, seen) => (await open(p)).waitForFunction((cursor) => Atlas.cursor >= cursor, seen.cursor, { timeout: 30_000 });
  /** Until both pages have sent everything and heard everything. */
  // Each page hears of the other's writes through the local core, as it would in production.
  const quiet = async () => {
    let still = 0;
    for (let i = 0; i < 80 && still < 4; i++) {
      await pageA.waitForTimeout(500);
      const [a, b] = await Promise.all([look(pageA), look(pageB)]);
      still = a.unconfirmed === 0 && b.unconfirmed === 0 && a.cursor === b.cursor ? still + 1 : 0;
    }
    await pageA.waitForTimeout(3500); // the 3 seconds in which the pages used to swap their words
  };
  const overlapping = (rects) => {
    const pairs = [];
    for (let i = 0; i < rects.length; i++)
      for (let j = i + 1; j < rects.length; j++) {
        const a = rects[i], b = rects[j];
        if (a.l < b.r && a.r > b.l && a.t < b.b && a.b > b.t) pairs.push(`${a.id}/${b.id}`);
      }
    return pairs;
  };
  const evidence = async (name) => {
    const a = await shot(`${name}-a`);
    await pageB.screenshot({ path: a.replace(/-a\.png$/, '-b.png') });
  };

  // 1. The same card's text, added to in both pages at once (KOB-101).
  const typeAt = async (p, key, text) => {
    const target = frameOf(p).locator('[data-k="k1"] [data-edit="text"]');
    // A card is selected by the first click; the second puts the caret in its text.
    await target.click();
    await p.waitForTimeout(300);
    await target.click();
    await frameOf(p).waitForFunction(() => !!document.activeElement?.closest?.('[contenteditable]'), null, { timeout: 5000 });
    await p.keyboard.press(key);
    await p.keyboard.type(text, { delay: 15 });
  };
  const leave = (p) => p.keyboard.press('Escape').then(() => p.keyboard.press('Escape'));
  const agree = async (what) => {
    const [a, b] = await Promise.all([look(pageA), look(pageB)]);
    const pageC = await page.context().newPage();
    await openAfter(pageC, a);
    const c = await look(pageC);
    await pageC.close();
    console.log(JSON.stringify({ step: what, a: a.text, b: b.text, openedLater: c.text }));
    check(b.text === a.text, `${what}: A shows ${JSON.stringify(a.text)} and B shows ${JSON.stringify(b.text)}`);
    check(c.text === a.text, `${what}: the pages show ${JSON.stringify(a.text)} but the stored board gives ${JSON.stringify(c.text)}`);
    check(a.shown?.trim() === a.text && b.shown?.trim() === b.text, `${what}: a page draws something other than what it holds`);
    return a.text;
  };
  const rounds = [['apples', 'bananas'], ['cherries', 'dates'], ['elderberries', 'figs']];
  for (const [i, [wa, wb]] of rounds.entries()) {
    await Promise.all([typeAt(pageA, 'Control+End', ` ${wa}`), typeAt(pageB, 'Control+End', ` ${wb}`)]);
    await Promise.all([leave(pageA), leave(pageB)]);
    await quiet();
    const text = await agree(`round ${i + 1}`);
    check(text.includes(wa) && text.includes(wb), `round ${i + 1}: ${JSON.stringify(text)} lost a word (${wa}, ${wb})`);
  }
  await evidence('board-converge-1-text');
  const added = await look(pageA);

  // At the start in A and at the end in B. Both stay; Undo in each page takes back only its own.
  await Promise.all([typeAt(pageA, 'Control+Home', 'Start '), typeAt(pageB, 'Control+End', ' finish')]);
  await Promise.all([leave(pageA), leave(pageB)]);
  await quiet();
  const ends = await agree('start and end');
  check(ends === `Start ${added.text} finish`, `start and end: ${JSON.stringify(ends)}`);
  const undo = (p) => frameOf(p).locator('#status').getByRole('button', { name: 'Undo', exact: true }).click();
  await undo(pageA);
  await quiet();
  const undoneA = await agree('undo in A');
  check(undoneA === `${added.text} finish`, `Undo in A should take out only "Start ": ${JSON.stringify(undoneA)}`);
  await undo(pageB);
  await quiet();
  const undoneB = await agree('undo in B');
  check(undoneB === added.text, `Undo in B should take out only " finish": ${JSON.stringify(undoneB)}`);
  await evidence('board-converge-1-undo');

  // A change reaches the other page as ops. It must not make either page read the board again.
  pageA.off('request', count);
  pageB.off('request', count);
  const writes = (calls['boards:appendOps'] ?? 0) + (calls['boards:saveSnapshot'] ?? 0);
  console.log(JSON.stringify({ step: 'calls', writes, calls }));
  check(writes >= 10, `only ${writes} writes: the count proves nothing`);
  for (const name of ['boards:load', 'boards:media', 'boards:list', 'boardComments:list', 'presence:boardRoom']) {
    const reads = calls[name] ?? 0;
    check(reads <= Math.ceil(writes / 10), `${reads} reads of ${name} for ${writes} writes`);
  }

  // 2. Both press Note at once: each makes a card where the other does.
  await Promise.all([pageA, pageB].map((p) => frameOf(p).locator('#tools [data-tool="text"]').click()));
  await quiet();
  const a2 = await look(pageA);
  const b2 = await look(pageB);
  await evidence('board-converge-2-cards');
  const pageD = await page.context().newPage();
  await openAfter(pageD, a2);
  const d2 = await look(pageD);
  await pageD.screenshot({ path: (await shot('board-converge-2-cards-d')) });
  console.log(JSON.stringify({ step: 'cards', a: a2.cards, b: b2.cards, openedLater: d2.cards, overlaps: { a: overlapping(a2.rects), b: overlapping(b2.rects), openedLater: overlapping(d2.rects) } }));
  check(a2.cards.length === 3, `A has ${a2.cards.length} cards, not 3`);
  check(b2.cards.length === 3, `B has ${b2.cards.length} cards, not 3`);
  check(!overlapping(a2.rects).length, `cards overlap in A: ${overlapping(a2.rects)}`);
  check(!overlapping(b2.rects).length, `cards overlap in B: ${overlapping(b2.rects)}`);
  check(!overlapping(d2.rects).length, `cards overlap in a page opened afterwards: ${overlapping(d2.rects)}`);
  const place = (cards) => JSON.stringify([...cards].sort((x, y) => (x.id < y.id ? -1 : 1)).map((c) => [c.x, c.y]));
  check(place(b2.cards) === place(a2.cards), `A and B place the cards differently: ${place(a2.cards)} against ${place(b2.cards)}`);
  check(place(d2.cards) === place(a2.cards), `a page opened afterwards places the cards differently: ${place(d2.cards)} against ${place(a2.cards)}`);
  await pageD.close();

  // 3. The component list leaves out the HTML widget, which only the desktop can show.
  const kinds = await frameOf(pageA).evaluate(() => {
    Atlas.select('cardA');
    if (document.getElementById('side').classList.contains('hidden')) MENU.toggleSide();
    return [...document.querySelectorAll('select[data-addsel] option')].map((o) => o.value).filter(Boolean);
  });
  await pageA.waitForTimeout(400);
  await evidence('board-converge-3-components');
  console.log(JSON.stringify({ step: 'components', kinds }));
  check(kinds.length > 5 && kinds.includes('text'), `the component list is ${JSON.stringify(kinds)}`);
  check(!kinds.includes('widget'), 'the component list offers an HTML widget');
  await other(pageA).close();
  assert.deepEqual(problems, [], problems.join('; '));
};

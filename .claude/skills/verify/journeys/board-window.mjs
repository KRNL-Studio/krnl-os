import assert from 'node:assert/strict';

/* An open canvas asks again for its latest changes on every edit, and moves on once there are more than a few
   (OPS_WINDOW in hub/src/boards/opsWindow.ts). Two pages on one board; nothing may be lost or come twice:
   1. 300 single edits, one after another. It prints how many times the watching page asked and what it received.
   2. One step of 45 changes in A while B watches, then both pages making 45 at once.
   3. Both pages offline while 130 changes are stored and A makes 45 of its own, then back online.
   After each, both pages and one opened afterwards hold the same board.
   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-window.mjs */
const card = (id, x) => ({
  id, x, y: 0,
  width: { mode: 'fixed', value: 200 },
  height: { mode: 'hug' },
  chrome: { background: true, border: true, fill: 'white' },
  components: [{ id: 'k1', kind: 'text', text: id }],
  children: [],
});
const CARDS = 50;

export default async ({ page, url, state, shot, rpc }) => {
  const { workspaceId, projectId } = state.ids;
  const seed = { id: 'bwin', name: 'Window', links: [], arrows: [], cards: Array.from({ length: CARDS }, (_, i) => card(`c${i}`, i * 300)) };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Window', board: JSON.stringify(seed) });
  const frameOf = (p) => p.frames().find((f) => f.url().includes('/canvas/'));
  const open = async (p) => {
    await p.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
    await p.locator('iframe[src^="/canvas/"]').waitFor();
    await p.frameLocator('iframe[src^="/canvas/"]').locator('#viewport [data-c]').first().waitFor();
    // Everything the canvas is handed from here, by its id.
    await frameOf(p).evaluate(() => {
      window.handed = [];
      const receive = Atlas.receive;
      Atlas.receive = function (entries) {
        window.handed.push(...entries.map((e) => e.hid));
        return receive.call(this, entries);
      };
    });
  };
  const b = await page.context().newPage();
  await open(page);
  await open(b);

  const asked = [];
  b.on('response', async (r) => {
    if (!r.url().endsWith('/api/rpc')) return;
    const { calls } = r.request().postDataJSON();
    const { results } = await r.json().catch(() => ({ results: [] }));
    calls.forEach((c, i) => c.path === 'boards:ops' && asked.push(Buffer.byteLength(JSON.stringify(results[i] ?? null))));
  });

  let made = 0;
  const stored = () => rpc('query', 'boards:ops', { boardId, after: 0 });
  /** Changes stored for somebody who is in neither page. */
  const append = async (count) => {
    const ops = Array.from({ length: count }, () => {
      const n = made++;
      return {
        hid: `w${n}`, label: 'Move card',
        op: JSON.stringify({ type: 'moveCard', cardId: `c${n % CARDS}`, x: (n % CARDS) * 300, y: 400 + n }),
        inv: JSON.stringify({ type: 'moveCard', cardId: `c${n % CARDS}`, x: (n % CARDS) * 300, y: 0 }),
      };
    });
    await rpc('mutation', 'boards:appendOps', { boardId, ops });
    return ops.at(-1).hid;
  };
  /** One step of `count` changes made in a page. */
  const burst = (p, count, y) =>
    frameOf(p).evaluate(({ count, y }) => {
      const ops = Array.from({ length: count }, (_, i) => ({ type: 'moveCard', cardId: `c${i}`, x: i * 300, y: y + i }));
      Atlas.apply({ type: 'batch', ops }, { label: 'Move cards', reflow: false });
    }, { count, y });
  const handed = (p, hid) => frameOf(p).waitForFunction((id) => window.handed.includes(id), hid, { timeout: 30_000, polling: 20 });
  const look = (p) => frameOf(p).evaluate(() => ({ places: Atlas.board.cards.map((c) => [c.id, c.x, c.y]).sort(), handed: window.handed, unsent: Atlas.unconfirmed(), cursor: Atlas.cursor }));
  /** Until `total` changes are stored and both pages have been handed the last of them; then the boards must be one. */
  const agree = async (step, total) => {
    let rows = await stored();
    for (let i = 0; i < 100 && rows.length < total; i++) {
      await page.waitForTimeout(200);
      rows = await stored();
    }
    assert.equal(rows.length, total, `${step}: ${rows.length} changes stored, not ${total}`);
    const last = rows.at(-1);
    for (const p of [page, b]) await handed(p, last.hid);
    const c = await page.context().newPage();
    await open(c);
    await frameOf(c).waitForFunction((t) => Atlas.cursor >= t, last._creationTime, { timeout: 30_000 });
    const [inA, inB, inC] = await Promise.all([page, b, c].map(look));
    await c.close();
    const order = rows.map((r) => r.hid);
    for (const [name, p] of [['A', inA], ['B', inB]]) {
      assert.deepEqual(p.handed, order, `${step}: ${name} was not handed each change once and in order`);
      assert.equal(p.unsent, 0, `${step}: ${name} still waits for a change of its own`);
    }
    assert.deepEqual(inB.places, inA.places, `${step}: A and B hold different boards`);
    assert.deepEqual(inC.places, inA.places, `${step}: a page opened afterwards holds a different board`);
    console.log(`ok - ${step}: ${total} changes, each once, and one board`);
  };

  // 1. One edit after another, each heard before the next.
  for (let i = 0; i < 300; i++) await handed(b, await append(1));
  await page.waitForTimeout(500); // the answer that a last move of the window asks for
  console.log(JSON.stringify({ step: 'watching 300 edits', queries: asked.length, bytes: asked.reduce((n, x) => n + x, 0), largest: Math.max(...asked) }));
  await agree('single edits', 300);

  // 2. More at once than the window holds.
  await burst(page, 45, 1000);
  await agree('a burst in A', 345);
  await Promise.all([burst(page, 45, 2000), burst(b, 45, 3000)]);
  await agree('a burst in each', 435);

  // 3. Behind, and back.
  const before = (await look(b)).cursor;
  await page.context().setOffline(true);
  await append(130);
  await burst(page, 45, 4000);
  await page.waitForTimeout(1500); // long enough to have heard, had the pages been online
  assert.equal((await look(b)).cursor, before, 'B was offline and heard of changes all the same');
  await page.context().setOffline(false);
  await agree('after being offline', 610);
  await shot('board-window-a');
  await shot('board-window-b', b);
  await b.close();
};

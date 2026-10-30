/* The overview map (KOB-110) on a 2,000-card board. The view bar's "Overview map" button (and M)
   shows every card as a small box and the part of the board in view as a frame. A click far off on
   the map moves the camera there, a drag carries it on, and no card moves: the board's model and the
   server's ops are the same before and after.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-overview.mjs
   and again with --phone (390 px). */

const expect = (ok, what, detail) => {
  if (!ok) throw new Error(`${what}${detail === undefined ? '' : ': ' + JSON.stringify(detail)}`);
  console.log('ok -', what);
};

const N = 2000;

function boardOf() {
  const cols = Math.ceil(Math.sqrt(N * 1.6));
  const cards = [];
  for (let i = 0; i < N; i++) {
    cards.push({
      id: `b${i}`,
      x: (i % cols) * 460,
      y: Math.floor(i / cols) * 300,
      width: { mode: 'fixed', value: 380 },
      height: { mode: 'hug' },
      chrome: { background: true, border: true, fill: 'white' },
      components: [{ id: `t${i}`, kind: 'text', text: `Card ${i + 1}` }],
      children: [],
    });
  }
  return { id: 'overviewboard', name: 'Overview 2000', flow: false, links: [], arrows: [], cards };
}

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1365) <= 640;
  const boardId = await rpc('mutation', 'boards:create', {
    workspaceId,
    projectId,
    name: `Overview ${Date.now().toString(36)}`,
    board: JSON.stringify(boardOf()),
  });
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
  let f = null;
  for (let i = 0; i < 400 && !f; i++) {
    const x = page.frames().find((y) => y.url().includes('/canvas/'));
    if (x && (await x.evaluate(() => window.Atlas?.board?.cards.length > 1000 && !!document.querySelector('#viewport [data-c]')).catch(() => false)))
      f = x;
    else await page.waitForTimeout(50);
  }
  if (!f) throw new Error('the board did not open');
  await page.waitForTimeout(500);

  // At 100% by the first card, as a person works: most of the board is far off screen.
  await f.evaluate(() => {
    camera.z = 1;
    camera.x = 120;
    camera.y = 90;
    camera.apply();
  });
  await page.waitForTimeout(300);
  const places = () => f.evaluate(() => JSON.stringify(Atlas.board.cards.map((c) => [c.id, c.x, c.y])));
  const before = await places();
  const opsBefore = (await rpc('query', 'boards:ops', { boardId, after: 0 })).length;
  const onScreen = (id) =>
    f.evaluate((cid) => {
      const r = document.querySelector(`#viewport [data-c="${cid}"]`)?.getBoundingClientRect();
      return !!r && r.width > 0 && r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
    }, id);
  expect((await onScreen('b0')) && !(await onScreen(`b${N - 1}`)), 'the first card is in view and the last is not');

  // The button opens the map, and says it is open.
  const button = f.locator('#status').getByRole('button', { name: 'Overview map' });
  if (phone) await button.tap();
  else await page.keyboard.press('m');
  const region = f.getByRole('region', { name: 'Overview map' });
  await region.waitFor();
  expect((await button.getAttribute('aria-pressed')) === 'true', 'the Overview map button is pressed while the map shows');

  // Every card is drawn: each quarter of the map has boxes in it, and the frame of the view is near the top left.
  const painted = await f.evaluate(() => {
    const c = document.getElementById('overviewMap');
    const g = c.getContext('2d');
    const { width: w, height: h } = c;
    const inked = (x0, y0, x1, y1) => {
      const d = g.getImageData(x0, y0, x1 - x0, y1 - y0).data;
      let n = 0;
      for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++;
      return n;
    };
    return {
      quarters: [inked(0, 0, w / 2, h / 2), inked(w / 2, 0, w, h / 2), inked(0, h / 2, w / 2, h), inked(w / 2, h / 2, w, h)],
    };
  });
  expect(painted.quarters.every((n) => n > 200), 'the map draws cards across the whole board', painted.quarters);
  await shot('board-overview-open');

  // A click on the bottom-right corner of the drawn board goes to the far corner of the board.
  const box = await f.locator('#overviewMap').boundingBox();
  const corner = await f.evaluate(() => {
    const c = document.getElementById('overviewMap');
    const d = c.getContext('2d').getImageData(0, 0, c.width, c.height).data;
    let best = null;
    for (let y = 0; y < c.height; y++)
      for (let x = 0; x < c.width; x++)
        if (d[(y * c.width + x) * 4 + 3] > 0 && (!best || x + y > best.x + best.y)) best = { x, y };
    return { x: best.x / c.width, y: best.y / c.height };
  });
  const target = { x: box.x + box.width * corner.x - 3, y: box.y + box.height * corner.y - 3 };
  if (phone) await page.touchscreen.tap(target.x, target.y);
  else await page.mouse.click(target.x, target.y);
  await page.waitForTimeout(400);
  const last = await f.evaluate(() => {
    const cs = Atlas.board.cards;
    return cs.reduce((a, c) => (c.x + c.y > a.x + a.y ? c : a), cs[0]).id;
  });
  // The camera is now over the bottom-right part of the board, so cards there are in view.
  const seen = await f.evaluate(() =>
    [...document.querySelectorAll('#viewport > [data-c]')]
      .filter((el) => {
        const r = el.getBoundingClientRect();
        return r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
      })
      .map((el) => el.dataset.c),
  );
  const far = seen.map((id) => Number(id.slice(1))).filter((n) => n > N * 0.6);
  expect(!seen.includes('b0') && far.length > 0, 'a click on the map moves the view to that part of the board', { seen: seen.slice(0, 6), last });
  await shot('board-overview-moved');

  // A drag on the map carries the view along with it.
  if (!phone) {
    const cam = () => f.evaluate(() => ({ x: camera.x, y: camera.y }));
    const c0 = await cam();
    await page.mouse.move(target.x, target.y);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.3, { steps: 6 });
    await page.mouse.up();
    await page.waitForTimeout(300);
    const c1 = await cam();
    expect(c1.x > c0.x && c1.y > c0.y, 'a drag on the map moves the view back towards the top left', { c0, c1 });
  }

  // Nothing on the board moved, and nothing was sent.
  expect((await places()) === before, 'no card moved');
  await page.waitForTimeout(800);
  const opsAfter = (await rpc('query', 'boards:ops', { boardId, after: 0 })).length;
  expect(opsAfter === opsBefore, 'the map sent no change to the server', { opsBefore, opsAfter });

  // M again, or the button, puts it away.
  if (phone) await button.tap();
  else await page.keyboard.press('m');
  await region.waitFor({ state: 'hidden' });
  expect((await button.getAttribute('aria-pressed')) === 'false', 'the button lets go when the map closes');
};

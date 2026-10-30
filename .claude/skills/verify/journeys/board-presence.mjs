import assert from 'node:assert/strict';

/* Who is on a board (KOB-109), with the verify instance's Realtime stand-in carrying it between two browsers.
   The owner and Bea, let in with a room code, open the same board. Each sees a list "On this board" naming
   both, themselves marked "(you)". The owner's pointer over the board shows on Bea's board where it is, under
   the owner's name, and the card each selects is ringed on the other's board under their name. When Bea
   leaves the board, she is gone from the owner's list and her ring goes with her.

   At phone width there is no pointer to share: the list, the rings and leaving are checked.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-presence.mjs
   (and --phone). */

export default async ({ page, url, state, rpc, shot, person }) => {
  const { workspaceId, projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1280) < 640;
  const tag = phone ? '-phone' : '';

  const canvasOf = async (p) => {
    for (let i = 0; i < 300; i++) {
      const f = p.frames().find((x) => x.url().includes('/canvas/'));
      if (f && (await f.evaluate(() => !!window.Atlas?.board && document.body.dataset.route === 'board').catch(() => false))) {
        await p.waitForTimeout(400);
        return f;
      }
      await p.waitForTimeout(50);
    }
    throw new Error('the board did not open');
  };
  const eventually = async (check, what, ms = 8000) => {
    const until = Date.now() + ms;
    let last;
    while (Date.now() < until) {
      last = await check();
      if (last) return last;
      await page.waitForTimeout(100);
    }
    throw new Error(`never happened: ${what}`);
  };
  const named = async (p) =>
    p.getByRole('list', { name: 'On this board' }).getByRole('listitem').evaluateAll((els) => els.map((el) => el.querySelector('.sr-only')?.textContent));

  const card = (id, x, y, words) => ({
    id, x, y, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [{ id: `k${id}`, kind: 'text', text: words }], children: [],
  });
  const board = { id: 'b', name: 'Plan', theme: 'paper', flow: false, links: [], arrows: [], cards: [card('cscope', 0, 0, 'Scope'), card('cbuild', 420, 0, 'Build')] };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Together ${Date.now().toString(36)}`, board: JSON.stringify(board) });
  const route = `/w/${workspaceId}/p/${projectId}/boards/${boardId}`;

  /* ---- Bea is let in, and may look at boards */
  const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
  const bea = await person('bea');
  await bea.rpc('mutation', 'rooms:enter', { code: display });
  const beaId = (await rpc('query', 'members:list', { workspaceId })).find((m) => m.member.name === 'Bea').member._id;
  await rpc('mutation', 'members:setAccess', { memberId: beaId, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'view', agents: 'view' } });

  /* ---- both open the board: each sees both, named */
  await page.goto(url(route));
  const f = await canvasOf(page);
  await bea.page.goto(url(route));
  const g = await canvasOf(bea.page);
  await eventually(async () => (await named(page).catch(() => [])).length === 2, 'the owner sees two people on the board');
  assert.deepEqual(await named(page), ['Verify Owner (you)', 'Bea'], 'the owner\'s list does not name both');
  await eventually(async () => (await named(bea.page).catch(() => [])).length === 2, 'Bea sees two people on the board');
  assert.deepEqual(await named(bea.page), ['Bea (you)', 'Verify Owner'], 'Bea\'s list does not name both');

  /* ---- the owner's pointer, on Bea's board */
  const people = (fr) =>
    fr.evaluate(() =>
      [...document.querySelectorAll('#people > *')].filter((el) => !el.hidden).map((el) => ({
        kind: el.className,
        name: el.querySelector('span')?.textContent,
        x: parseFloat(el.style.left),
        y: parseFloat(el.style.top),
        w: parseFloat(el.style.width) || 0,
        h: parseFloat(el.style.height) || 0,
      })),
    );
  if (!phone) {
    const scope = await f.locator('#viewport [data-c="cscope"]').boundingBox();
    await page.mouse.move(scope.x + scope.width + 60, scope.y + 120, { steps: 4 });
    // The canvas is a frame in the page: its own coordinates start at the frame's corner.
    const inset = await page.locator('iframe[title^="Board"]').boundingBox();
    const want = await f.evaluate(({ x, y }) => camera.toBoard(x, y), { x: scope.x + scope.width + 60 - inset.x, y: scope.y + 120 - inset.y });
    const seen = await eventually(async () => (await people(g)).find((p) => p.kind === 'person'), 'Bea sees the owner\'s pointer');
    assert.equal(seen.name, 'Verify Owner', 'the pointer is not named');
    await eventually(async () => {
      const p = (await people(g)).find((x) => x.kind === 'person');
      return p && Math.abs(p.x - want.x) <= 2 && Math.abs(p.y - want.y) <= 2;
    }, 'the pointer is where the owner\'s is');
    await bea.page.waitForTimeout(200);
    await bea.shot('board-presence-pointer');
  }

  /* ---- each one's selected card, ringed on the other's board */
  const tap = (p, loc) => (phone ? loc.tap() : loc.click());
  await tap(page, f.locator('#viewport [data-c="cscope"]'));
  const ringOn = async (fr, id, name) => {
    const box = await fr.evaluate((cid) => { const c = Atlas.card(cid); return { x: c.x, y: c.y, w: c._w, h: c._h }; }, id);
    return (await people(fr)).find((p) => p.kind === 'personring' && p.name === name && p.x === box.x && p.y === box.y && Math.abs(p.w - box.w) < 1 && Math.abs(p.h - box.h) < 1);
  };
  await eventually(() => ringOn(g, 'cscope', 'Verify Owner'), 'Bea sees the card the owner selected');
  await tap(bea.page, g.locator('#viewport [data-c="cbuild"]'));
  await eventually(() => ringOn(f, 'cbuild', 'Bea'), 'the owner sees the card Bea selected');
  await page.waitForTimeout(300);
  await shot(`board-presence-owner${tag}`);
  await bea.shot(`board-presence-bea${tag}`);

  /* ---- Bea leaves: she is gone from the list, and her ring with her */
  await bea.page.goto(url(state.routes.inbox));
  await eventually(async () => (await named(page).catch(() => [])).length === 0, 'Bea is gone from the owner\'s list');
  await eventually(async () => !(await people(f)).some((p) => p.name === 'Bea'), 'Bea\'s ring is gone');
  await shot(`board-presence-left${tag}`);
};

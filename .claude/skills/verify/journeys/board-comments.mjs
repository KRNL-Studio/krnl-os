import assert from 'node:assert/strict';

/* Comments on cards (KOB-107). The owner selects a card and presses Comment in the bar over it: the sheet
   beside the board takes the comment, the server holds it on that card, and the board itself is as it was,
   with no change written. The card wears a badge with its open comments, which follows it when it is dragged
   and is still there after a reload.

   Then Bea, let in with a room code and allowed to comment on boards but not change them, opens the board in
   her own browser: the badge is there, and pressing it shows the owner's comment. She replies and resolves the
   thread, and the owner sees it resolved by her after a reload. A drag on a card only pans for her, and she
   starts a thread of her own by selecting a card and pressing Comment.

   At phone width the owner taps a card, comments from the bar, and the sheet comes up from the bottom.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-comments.mjs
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
  const until = async (read, ok, what) => {
    for (let i = 0; i < 80; i++) {
      const v = await read();
      if (ok(v)) return v;
      await page.waitForTimeout(250);
    }
    throw new Error(`never happened: ${what}`);
  };

  const card = (id, x, y, words) => ({
    id, x, y, width: { mode: 'fixed', value: 300 }, height: { mode: 'hug' },
    chrome: { background: true, border: true, fill: 'white' },
    components: [{ id: `k${id}`, kind: 'text', text: words }], children: [],
  });
  const board = { id: 'b', name: 'Plan', theme: 'paper', flow: false, links: [], arrows: [], cards: [card('cscope', 0, 0, 'Scope'), card('cbuild', 420, 0, 'Build')] };
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Comments ${Date.now().toString(36)}`, board: JSON.stringify(board) });
  const route = `/w/${workspaceId}/p/${projectId}/boards/${boardId}`;
  const threads = async (who = rpc) => (await who('query', 'boardComments:list', { boardId })).threads;
  const loaded = async () => rpc('query', 'boards:load', { boardId });
  const before = (await loaded()).board;

  await page.goto(url(route));
  let f = await canvasOf(page);

  /* ---- the owner comments on a card from the bar over it */
  const scope = f.locator('#viewport [data-c="cscope"]');
  if (phone) await scope.tap(); else await scope.click();
  const commentBtn = f.getByRole('toolbar').getByRole('button', { name: 'Comment on this card' });
  if (phone) await commentBtn.tap(); else await commentBtn.click();
  let sheet = page.getByRole('dialog', { name: 'Comments on Scope' });
  await sheet.waitFor();
  const words = phone ? 'Is this the whole scope?' : 'Is the scope too wide for one release?';
  await sheet.getByRole('textbox', { name: 'Comment on this card' }).fill(words);
  await sheet.getByRole('button', { name: 'Comment', exact: true }).click();
  await sheet.getByRole('article').getByText(words).waitFor();
  await shot(`board-comments-sheet${tag}`);
  let t = await until(threads, (x) => x.length === 1, 'the comment saved');
  assert.deepEqual([t[0].cardId, t[0].resolved, t[0].comments.map((c) => [c.author, c.body])], ['cscope', false, [['Verify Owner', words]]], 'the comment is not on the card it was written on');
  // The board is as it was: commenting wrote no change to it.
  assert.equal((await loaded()).board, before, 'commenting changed the board');
  assert.deepEqual(await rpc('query', 'boards:ops', { boardId, after: 0 }), [], 'commenting wrote a change to the board');

  /* ---- the card wears a badge, over its corner */
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });
  const badge = (fr) => fr.getByRole('button', { name: '1 open comment on Scope' });
  await badge(f).waitFor();
  const onCorner = (fr) =>
    fr.evaluate(() => {
      const b = document.querySelector('#talk [data-talk="cscope"]').getBoundingClientRect();
      const c = document.querySelector('#viewport [data-c="cscope"]').getBoundingClientRect();
      const x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2;
      return Math.abs(x - c.right) < 24 && Math.abs(y - c.top) < 24;
    });
  assert.ok(await onCorner(f), 'the badge is not on the card\'s corner');

  /* ---- a zoom leaves it one size on screen, and only its own layer pays for that (KOB-75) */
  const zoomed = async (act) => {
    await f.evaluate((a) => { for (let i = 0; i < 3; i++) document.querySelector(`#status [data-act="${a}"]`).click(); }, act);
    await page.waitForTimeout(400);
    return f.evaluate(() => ({
      height: document.querySelector('#talk [data-talk="cscope"]').getBoundingClientRect().height,
      scale: new DOMMatrix(getComputedStyle(document.getElementById('viewport')).transform).a,
    }));
  };
  const near = await zoomed('zoomIn');
  const far = await zoomed('zoomOut');
  assert.notEqual(near.scale, far.scale, 'the board did not zoom');
  assert.ok(Math.abs(near.height - far.height) < 1, `the badge changed size with the zoom: ${near.height} and ${far.height}`);
  assert.equal(await f.evaluate(() => document.getElementById('viewport').style.getPropertyValue('--unzoom')), '',
    'every card inherits a property set on #viewport, and a zoom restyles them all');
  await f.evaluate(() => Atlas.select(null, null));
  await page.waitForTimeout(300);
  await shot(`board-comments-badge${tag}`);

  if (phone) {
    await page.reload();
    f = await canvasOf(page);
    await badge(f).waitFor();
    return;
  }

  /* ---- the card is dragged: the badge goes with it, and is still on it after a reload */
  const box = await scope.boundingBox();
  await page.mouse.move(box.x + box.width / 2, box.y + 6);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + 120, box.y + 260, { steps: 10 });
  await page.mouse.up();
  await until(() => rpc('query', 'boards:ops', { boardId, after: 0 }), (ops) => ops.some((o) => o.label === 'Move card'), 'the move saved');
  await page.waitForTimeout(500);
  assert.ok(await onCorner(f), 'the badge did not follow the card');
  await page.reload();
  f = await canvasOf(page);
  await badge(f).waitFor();
  assert.ok(await onCorner(f), 'the badge is not on the moved card after a reload');
  const placed = await f.evaluate(() => { const c = Atlas.card('cscope'); return { x: c.x, y: c.y }; });
  assert.ok(placed.y > 100, 'the card did not move', placed);
  t = await threads();
  assert.equal(t[0].cardId, 'cscope', 'the thread left its card when the card moved');

  /* ---- Bea, who may comment but not change the board, reads, replies and resolves */
  const { display } = await rpc('mutation', 'rooms:createCode', { workspaceId });
  const bea = await person('bea');
  await bea.rpc('mutation', 'rooms:enter', { code: display });
  const members = await rpc('query', 'members:list', { workspaceId });
  const beaId = members.find((m) => m.member.name === 'Bea').member._id;
  await rpc('mutation', 'members:setAccess', { memberId: beaId, perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'comment', agents: 'view' } });

  await bea.page.goto(url(route));
  let g = await canvasOf(bea.page);
  assert.ok(await g.evaluate(() => window.READONLY === true), 'Bea can change a board she may only comment on');
  await badge(g).click();
  sheet = bea.page.getByRole('dialog', { name: 'Comments on Scope' });
  await sheet.waitFor();
  const thread = sheet.getByRole('article', { name: /^Thread by Verify Owner/ });
  await thread.getByText(words).waitFor();
  await thread.getByRole('button', { name: 'Reply' }).click();
  await thread.getByRole('textbox', { name: 'Reply' }).fill('Cut the importer and it fits.');
  await thread.getByRole('button', { name: 'Reply', exact: true }).click();
  await thread.getByText('Cut the importer and it fits.').waitFor();
  await thread.getByRole('button', { name: 'Resolve' }).click();
  await thread.getByText('Resolved by Bea').waitFor();
  await bea.shot('board-comments-bea-resolved');
  t = await until(threads, (x) => x[0]?.resolved, 'the thread resolved');
  assert.deepEqual([t[0].resolvedBy, t[0].comments.map((c) => c.author)], ['Bea', ['Verify Owner', 'Bea']], 'Bea\'s reply and resolve were not saved');
  await bea.page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'hidden' });
  // Nothing is open on the card now, so it wears no badge.
  await badge(g).waitFor({ state: 'detached' });

  /* ---- for her a drag on a card pans, and Comment in the bar starts a thread of her own */
  const build = g.locator('#viewport [data-c="cbuild"]');
  const bb = await build.boundingBox();
  await bea.page.mouse.move(bb.x + bb.width / 2, bb.y + 6);
  await bea.page.mouse.down();
  await bea.page.mouse.move(bb.x + bb.width / 2 - 80, bb.y + 120, { steps: 8 });
  await bea.page.mouse.up();
  await bea.page.waitForTimeout(400);
  assert.deepEqual(await g.evaluate(() => { const c = Atlas.card('cbuild'); return [c.x, c.y]; }), [420, 0], 'Bea moved a card on a board she may only comment on');
  assert.equal(await g.locator('.flash, #flash').filter({ hasText: 'View only' }).count(), 0, 'the drag was refused with a warning rather than panning');
  await g.getByRole('toolbar').getByRole('button', { name: 'Comment on this card' }).click();
  sheet = bea.page.getByRole('dialog', { name: 'Comments on Build' });
  await sheet.waitFor();
  await sheet.getByRole('textbox', { name: 'Comment on this card' }).fill('Who builds this?');
  await sheet.getByRole('button', { name: 'Comment', exact: true }).click();
  await sheet.getByRole('article').getByText('Who builds this?').waitFor();
  t = await until(threads, (x) => x.length === 2, 'Bea\'s thread saved');
  assert.deepEqual([t[1].cardId, t[1].comments[0].author], ['cbuild', 'Bea'], 'Bea\'s thread is not on the card she chose');
  assert.equal((await loaded()).board === before, false, 'the board should hold the owner\'s move');
  assert.deepEqual((await rpc('query', 'boards:ops', { boardId, after: 0 })).map((o) => o.label), ['Move card'], 'a comment wrote a change to the board');

  /* ---- the owner, after a reload, sees both: one resolved by Bea, one open on Build */
  await page.reload();
  f = await canvasOf(page);
  await f.getByRole('button', { name: '1 open comment on Build' }).waitFor();
  await page.getByRole('button', { name: 'Canvas actions' }).click();
  await page.getByRole('menuitem', { name: /^Comments/ }).click();
  sheet = page.getByRole('dialog', { name: 'Comments' });
  await sheet.waitFor();
  await sheet.getByRole('article', { name: 'Thread by Bea on Build' }).waitFor();
  await sheet.getByRole('article', { name: 'Thread by Verify Owner on Scope, resolved' }).getByText('Resolved by Bea').waitFor();
  await shot('board-comments-all');
  // "On Build" goes to that card's threads.
  await sheet.getByRole('button', { name: 'On Build' }).click();
  await page.getByRole('dialog', { name: 'Comments on Build' }).waitFor();
  // The sheet moves focus into itself just after it opens. Faster than any person, typing lost the end of the sentence.
  await page.waitForTimeout(300);

  /* ---- comments reach the inbox (KOB-156). The owner @mentions Bea on her thread, and her inbox says where */
  const replyBox = page.getByRole('dialog', { name: 'Comments on Build' }).getByRole('article', { name: /^Thread by Bea/ });
  await replyBox.getByRole('button', { name: 'Reply' }).click();
  const writing = replyBox.getByRole('textbox', { name: 'Reply' });
  await writing.pressSequentially('I will, or @Be');
  await page.getByRole('listbox', { name: 'Mention someone' }).getByRole('option', { name: /Bea/ }).click();
  await replyBox.getByRole('button', { name: 'Reply', exact: true }).click();
  await replyBox.getByText('@Bea', { exact: true }).waitFor();
  await shot('board-comments-mention');

  await bea.page.goto(url(`/w/${workspaceId}/inbox`));
  const item = bea.page.locator('.inbox-row').filter({ hasText: 'I will, or' }).first();
  await item.waitFor({ timeout: 15_000 });
  await bea.shot('board-comments-inbox');
  await item.click();
  await bea.page.locator('.inbox-sheet').getByRole('button', { name: 'Open the canvas' }).click();
  await bea.page.getByRole('dialog', { name: 'Comments on Build' }).waitFor({ timeout: 15_000 });
  assert.ok(bea.page.url().includes(`/boards/${boardId}`), `the item opened ${bea.page.url()}`);
  await bea.shot('board-comments-from-inbox');

  // The owner wrote the thread Bea replied in, so their inbox has that too.
  const mine = await rpc('query', 'inbox:list', { workspaceId, done: false });
  assert.ok(mine.some((i) => i.n.kind === 'comment' && i.n.cardId === 'cscope'), 'the owner was not told of Bea\'s reply');
};

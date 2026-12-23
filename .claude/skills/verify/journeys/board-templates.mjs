import assert from 'node:assert/strict';

/* Boards to start from (KOB-106). On a computer, New › Canvas offers a blank canvas and three templates, each drawn
   as it will open. Project plan makes a board of a goal, three milestones with tasks, a launch and the risks,
   joined by six arrows: one card is edited, and after a reload the cards, arrows and words are as they were, in
   the canvas and in the server's snapshot. Then Canvas actions' Insert template puts a retrospective and a
   decision flow beside what is there, each as one step that Undo takes back.

   At phone width this journey starts with a blank board made through the API and uses Insert template on it.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-templates.mjs
   (and --phone). */

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1280) < 640;
  const tag = phone ? '-phone' : '';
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
  const snapshot = async (boardId, ok, what) => {
    for (let i = 0; i < 80; i++) {
      const b = JSON.parse((await rpc('query', 'boards:load', { boardId })).board);
      if (ok(b)) return b;
      await page.waitForTimeout(250);
    }
    throw new Error(`not saved: ${what}`);
  };
  const words = (c) => c.components.map((k) => [k.text, ...(k.items ?? [])].filter(Boolean).join(' ')).join(' ');

  let boardId;
  if (!phone) {
    /* ---- New › Canvas offers a blank canvas and the templates, each drawn */
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards`));
    await page.getByRole('main').getByRole('button', { name: 'New', exact: true }).click();
    await page.getByRole('menuitem', { name: /^Canvas/ }).click();
    const dialog = page.getByRole('dialog', { name: 'New canvas' });
    await dialog.waitFor();
    const choices = await dialog
      .getByRole('list', { name: 'Ways to start' })
      .getByRole('button')
      .evaluateAll((els) => els.map((el) => el.getAttribute('aria-label')));
    assert.deepEqual(
      choices,
      ['Blank canvas', 'Retrospective', 'Project plan', 'Decision flow'],
      'New canvas does not offer the blank canvas and three templates',
    );
    assert.ok((await dialog.locator('svg rect').count()) > 20, 'the templates are not drawn in the picker');
    await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
    await shot('board-templates-picker');

    /* ---- a project plan, made and opened */
    await dialog.getByRole('button', { name: 'Project plan', exact: true }).click();
    await page.waitForURL(/\/boards\/[^/]+$/);
    boardId = page.url().split('/').pop();
    let f = await canvas();
    let b = await snapshot(boardId, (x) => x.cards.length === 6, 'the plan');
    assert.equal((await rpc('query', 'boards:load', { boardId })).name, 'Project plan', 'the board is not named after the template');
    assert.equal(b.arrows.length, 6, 'the plan does not have its six arrows');
    const drawn = await f.evaluate(() => ({ cards: document.querySelectorAll('#viewport > [data-c]').length, arrows: document.querySelectorAll('#wires path.wire').length }));
    assert.deepEqual(drawn, { cards: 6, arrows: 6 }, 'the canvas does not draw the plan');
    await shot('board-templates-plan');

    /* ---- its cards are ordinary cards: the goal is rewritten */
    const goal = b.cards.find((c) => words(c).includes('Goal'));
    await f.evaluate((id) => Atlas.select(id, null), goal.id);
    await page.waitForTimeout(200);
    const line = f.locator(`#viewport [data-c="${goal.id}"] [data-edit="text"]`).nth(1);
    await line.click();
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+a' : 'Control+a');
    await page.keyboard.type('Ship the venue guide by Friday');
    await page.keyboard.press('Escape');
    b = await snapshot(boardId, (x) => words(x.cards.find((c) => c.id === goal.id)).includes('Ship the venue guide by Friday'), 'the rewritten goal');

    /* ---- after a reload, the same cards, arrows and words */
    await page.reload();
    f = await canvas();
    const after = await f.evaluate((id) => ({
      cards: document.querySelectorAll('#viewport > [data-c]').length,
      arrows: document.querySelectorAll('#wires path.wire').length,
      goal: document.querySelector(`#viewport [data-c="${id}"]`).textContent,
      launch: !!document.querySelector('#viewport .card.shape-ellipse'),
    }), goal.id);
    assert.ok(after.cards === 6 && after.arrows === 6 && after.launch, 'the plan is not the same after a reload', after);
    assert.match(after.goal, /Ship the venue guide by Friday/, 'the rewritten goal is lost after a reload');
  } else {
    boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: `Phone plan ${Date.now().toString(36)}` });
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
    await canvas();
  }

  /* ---- Insert template: beside what is there, as one step */
  const f = await canvas();
  const insert = async (name) => {
    const actions = page.getByRole('button', { name: 'Canvas actions' });
    if (phone) await actions.tap();
    else await actions.click();
    const sub = page.getByRole('menuitem', { name: 'Insert template' });
    if (phone) await sub.tap();
    else await sub.click();
    await page.getByRole('menuitem', { name, exact: true }).click();
  };
  const before = JSON.parse((await rpc('query', 'boards:load', { boardId })).board);
  const right = Math.max(...before.cards.map((c) => c.x + (c.width?.value ?? 380)), -Infinity);
  await insert('Retrospective');
  let b = await snapshot(boardId, (x) => x.cards.length === before.cards.length + 11, 'the inserted retrospective');
  const added = b.cards.filter((c) => !before.cards.some((o) => o.id === c.id));
  if (before.cards.length) assert.ok(added.every((c) => c.x > right), 'the template was put on top of what was there', { right, xs: added.map((c) => c.x) });
  assert.deepEqual(await f.evaluate(() => [...Atlas.picked].length), 11, 'the inserted cards are not selected together');
  assert.ok(added.some((c) => c.components.some((k) => k.kind === 'checklist')), 'the actions checklist is missing');
  await shot(`board-templates-retro${tag}`);

  // One Undo takes the whole template back.
  await f.evaluate(() => document.body.focus());
  if (phone) await f.locator('#status').getByRole('button', { name: /^Undo/ }).tap();
  else await page.keyboard.press(process.platform === 'darwin' ? 'Meta+z' : 'Control+z');
  b = await snapshot(boardId, (x) => x.cards.length === before.cards.length, 'the undone retrospective');

  /* ---- a decision flow: shapes, and labelled arrows */
  await insert('Decision flow');
  b = await snapshot(boardId, (x) => x.cards.length === before.cards.length + 5, 'the inserted decision flow');
  const labels = b.arrows.map((a) => a.label).filter(Boolean);
  assert.ok(labels.includes('Yes') && labels.includes('No'), 'the decision flow lost its labelled arrows', labels);
  assert.ok(b.cards.some((c) => c.chrome.shape === 'diamond'), 'the decision flow has no diamond');
  await page.waitForTimeout(300);
  await shot(`board-templates-decision${tag}`);
  // In the canvas after a reload too.
  await page.reload();
  const g = await canvas();
  const labelled = await g.evaluate(() => [...document.querySelectorAll('#wires .wirelabel')].map((t) => t.textContent));
  assert.ok(labelled.includes('Yes') && labelled.includes('No'), 'the labels are not drawn after a reload', labelled);
};

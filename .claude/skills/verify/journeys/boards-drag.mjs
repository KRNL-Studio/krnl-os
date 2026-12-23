import assert from "node:assert/strict";

/* Cards stay where they are dropped, and nothing moves that you did not move (KOB-81, KOB-82). A double-click opens
   a board link in Chrome (KOB-79). It builds a board through the API with the layout on (the default): three loose
   cards side by side, and two cards joined by an arrow. Then, with the mouse:
   - dragging the left loose card over the middle one moves only it;
   - dragging a connected card leaves it where it was dropped, turns the layout off in the same step, and moves no
     other card; Undo puts both back;
   - connecting two cards after that leaves both where they are;
   - double-clicking a board-link card opens that board.
   Positions are read from the board the canvas saved (boards:get), not only from the screen. */

const card = (id, x, y, text, extra = []) => ({
  id,
  x,
  y,
  width: { mode: "fixed", value: 300 },
  height: { mode: "hug" },
  chrome: { background: true, border: true, fill: "white" },
  components: [{ id: `${id}t`, kind: "headline", text }, ...extra],
  children: [],
});

export default async ({ page, url, state, rpc, shot }) => {
  assert.equal(state.preview, false, "needs the real local app");
  const { workspaceId, projectId } = state.ids;
  const other = await rpc("mutation", "boards:create", {
    workspaceId,
    projectId,
    name: "Linked board",
    board: JSON.stringify({
      id: "linked",
      name: "Linked board",
      links: [],
      arrows: [],
      cards: [card("L1", 0, 0, "Over here")],
    }),
  });
  // A board link names the board by its key.
  const otherKey = (
    await rpc("query", "boards:list", { workspaceId, projectId })
  ).boards.find((b) => b._id === other).key;
  const board = {
    id: "drag",
    name: "Drag check",
    links: [],
    cards: [
      card("P1", 0, 0, "Left"),
      card("P2", 350, 0, "Middle"),
      card("P3", 700, 0, "Right"),
      card("F1", 0, 500, "Start"),
      card("F2", 500, 740, "Next"),
      card("G1", 1200, 0, "Go", [
        {
          id: "G1b",
          kind: "board",
          boardId: otherKey,
          boardName: "Linked board",
        },
      ]),
      card("Q1", 1200, 500, "Lone one"),
      card("Q2", 1600, 500, "Lone two"),
    ],
    arrows: [{ id: "a1", from: { cardId: "F1" }, to: { cardId: "F2" } }],
  };
  const boardId = await rpc("mutation", "boards:create", {
    workspaceId,
    projectId,
    name: board.name,
    board: JSON.stringify(board),
  });
  await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));

  let f;
  for (let i = 0; i < 400 && !f; i++) {
    const c = page.frames().find((x) => x.url().includes("/canvas/"));
    if (
      c &&
      (await c
        .evaluate(
          () =>
            !!(
              window.Atlas &&
              Atlas.board &&
              document.querySelector('#viewport [data-c="P1"]')
            ),
        )
        .catch(() => false))
    )
      f = c;
    else await page.waitForTimeout(25);
  }
  assert.ok(f, "the board opened");
  await page.waitForTimeout(500);
  const frame = await page.locator('iframe[src^="/canvas/"]').boundingBox();
  const places = () =>
    f.evaluate(() =>
      Object.fromEntries(Atlas.board.cards.map((c) => [c.id, [c.x, c.y]])),
    );
  // What the canvas saved: its snapshot, written 1.5s after the last change, once `done` holds for it.
  const saved = async (done) => {
    await f.evaluate(() => Atlas.flush());
    let b;
    for (let i = 0; i < 40; i++) {
      const row = await rpc("query", "boards:load", { boardId });
      const parsed = JSON.parse(row.board);
      b = {
        flow: parsed.flow,
        cards: Object.fromEntries(parsed.cards.map((c) => [c.id, [c.x, c.y]])),
      };
      if (row.snapshotAt > 0 && done(b)) break;
      await page.waitForTimeout(250);
    }
    return b;
  };
  const boxOf = async (id) => {
    const r = await f.evaluate(
      (cid) =>
        document
          .querySelector(`#viewport [data-c="${cid}"]`)
          .getBoundingClientRect()
          .toJSON(),
      id,
    );
    return { x: frame.x + r.x, y: frame.y + r.y, w: r.width, h: r.height };
  };
  const drag = async (id, dx, dy) => {
    const b = await boxOf(id);
    const sx = b.x + 40,
      sy = b.y + 8;
    await page.mouse.move(sx, sy);
    await page.mouse.down();
    for (let s = 1; s <= 20; s++) {
      await page.mouse.move(sx + (dx * s) / 20, sy + (dy * s) / 20);
      await page.waitForTimeout(16);
    }
    await page.mouse.up();
    await page.waitForTimeout(400);
    await page.keyboard.press("Escape");
  };
  const z = await f.evaluate(() => camera.z);

  // The layout is on, as on a new board. What it put where is the starting point.
  assert.notEqual(
    await f.evaluate(() => Atlas.board.flow),
    false,
    "the layout starts on",
  );
  const start = await places();

  // KOB-82: drag the left loose card over the middle one. Only it moves.
  await drag("P1", 300 * z, 20 * z);
  const afterPush = await places();
  assert.notDeepEqual(afterPush.P1, start.P1, "the dragged card moved");
  for (const id of ["P2", "P3", "F1", "F2", "G1", "Q1", "Q2"])
    assert.deepEqual(
      afterPush[id],
      start[id],
      `${id} moved though nobody moved it`,
    );
  await shot("boards-drag-overlap");

  // KOB-81: drag a connected card. It stays where it was dropped; the layout lets go; nothing else moves.
  await drag("F2", 200 * z, 150 * z);
  await page.waitForTimeout(600);
  const afterConnected = await places();
  assert.notDeepEqual(
    afterConnected.F2,
    afterPush.F2,
    "the connected card stays where it was dropped",
  );
  for (const id of ["P1", "P2", "P3", "F1", "G1", "Q1", "Q2"])
    assert.deepEqual(
      afterConnected[id],
      afterPush[id],
      `${id} moved though nobody moved it`,
    );
  assert.equal(
    await f.evaluate(() => Atlas.board.flow),
    false,
    "the layout is off",
  );
  const text = await f.evaluate(() => document.body.innerText);
  assert.ok(!/layout holds/i.test(text), 'no "the layout holds" message');
  await shot("boards-drag-connected");
  const s = await saved((b) => b.flow === false);
  assert.equal(s.flow, false, "the layout is off on the server too");
  assert.deepEqual(s.cards.F2, afterConnected.F2, "the drop is saved");

  // Undo puts the card back and the layout on, in one step.
  await f.evaluate(() => Atlas.undo());
  await page.waitForTimeout(400);
  assert.deepEqual(
    (await places()).F2,
    afterPush.F2,
    "Undo puts the card back",
  );
  assert.notEqual(
    await f.evaluate(() => Atlas.board.flow),
    false,
    "Undo turns the layout back on",
  );
  await f.evaluate(() => Atlas.redo());
  await page.waitForTimeout(400);
  assert.deepEqual(
    (await places()).F2,
    afterConnected.F2,
    "Redo drops it again",
  );

  // With the layout off, connecting two placed cards moves neither.
  const lone = await places();
  await f.evaluate(() =>
    Atlas.apply(
      {
        type: "createArrow",
        arrow: { id: "a2", from: { cardId: "Q1" }, to: { cardId: "Q2" } },
      },
      { label: "Connect cards" },
    ),
  );
  await page.waitForTimeout(600);
  const joined = await places();
  assert.deepEqual(
    [joined.Q1, joined.Q2],
    [lone.Q1, lone.Q2],
    "connecting cards moved them",
  );

  // KOB-79: double-click a board link to open it.
  const g = await f.evaluate(() =>
    document
      .querySelector("#viewport [data-goboard]")
      .getBoundingClientRect()
      .toJSON(),
  );
  await page.mouse.dblclick(
    frame.x + g.x + g.width / 2,
    frame.y + g.y + g.height / 2,
  );
  await page.waitForURL((u) => u.pathname.includes(`/boards/${other}`), {
    timeout: 5000,
  });
  await shot("boards-link-opened");
};

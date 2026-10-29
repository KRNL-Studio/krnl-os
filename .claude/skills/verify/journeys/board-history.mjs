/* A board's History after a reload (KOB-96). Add a note and write in it, wait for saving, reload
   three times: History still lists both changes, each with who made it and when. Then take the board
   back to before the writing from History, and a second page opened afterwards shows it that way.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-history.mjs */

const expect = (ok, what, detail) => {
  if (!ok)
    throw new Error(
      `${what}${detail === undefined ? "" : ": " + JSON.stringify(detail)}`,
    );
  console.log("ok -", what);
};

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const boardId = await rpc("mutation", "boards:create", {
    workspaceId,
    projectId,
    name: "History",
    board: JSON.stringify({
      id: "hist1",
      name: "History",
      flow: false,
      links: [],
      arrows: [],
      cards: [],
    }),
  });
  const route = url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`);
  const frameOf = (p) => p.frames().find((f) => f.url().includes("/canvas/"));
  const open = async (p) => {
    await p.goto(route);
    for (let i = 0; i < 100; i++) {
      const f = frameOf(p);
      if (
        f &&
        (await f
          .evaluate(
            () =>
              !!(
                window.Atlas &&
                Atlas.board &&
                Atlas.historyLoaded !== undefined
              ),
          )
          .catch(() => false))
      ) {
        await p.waitForTimeout(800);
        return f;
      }
      await p.waitForTimeout(100);
    }
    throw new Error("the board did not open");
  };
  const saved = async (ok, what) => {
    for (let i = 0; i < 60; i++) {
      const b = JSON.parse(
        (await rpc("query", "boards:load", { boardId })).board,
      );
      if (ok(b)) return b;
      await page.waitForTimeout(250);
    }
    throw new Error(`not saved: ${what}`);
  };
  /** The History tab's rows, newest first, as a person reads them. */
  const history = async (f) => {
    if (
      await f.evaluate(
        () =>
          document.getElementById("side").classList.contains("hidden") ||
          document.body.classList.contains("sidehidden"),
      )
    ) {
      await f.getByRole("button", { name: "Toggle the inspector" }).click();
    }
    await f.locator("#tabs").getByRole("button", { name: "History" }).click();
    await page.waitForTimeout(200);
    return f.locator("#body .hrow").evaluateAll((rows) =>
      rows.map((r) => ({
        name: r.querySelector(".name").textContent.trim(),
        when: r.querySelector(".when").textContent.trim(),
      })),
    );
  };

  let f = await open(page);
  await f.locator("#tools").getByRole("button", { name: "Add a note" }).click();
  await page.waitForTimeout(300);
  await page.keyboard.type("Remember this");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  const noteId = await f.evaluate(() => Atlas.board.cards[0]?.id);
  await saved(
    (b) => b.cards[0]?.components?.[0]?.text === "Remember this",
    "the note",
  );
  for (let i = 0; i < 20 && (await f.evaluate(() => Atlas.unconfirmed())); i++)
    await page.waitForTimeout(250);
  const before = await history(f);
  expect(
    before.map((r) => r.name).join(", ") === "Edit text, Add note",
    "History lists the writing and the note",
    before,
  );
  await shot("board-history-before");

  // Three reloads: the rows stay, each saying who and when.
  for (let run = 1; run <= 3; run++) {
    f = await open(page);
    const rows = await history(f);
    expect(
      rows.map((r) => r.name).join(", ") === "Edit text, Add note",
      `after reload ${run} History still lists both`,
      rows,
    );
    expect(
      rows.every((r) => /^You · \d{1,2}:\d{2}:\d{2}/.test(r.when)),
      `after reload ${run} each row says who and when`,
      rows,
    );
  }
  await shot("board-history-reloaded");

  // Take the board back to just after the note was added, before the writing.
  await f.locator("#body .hrow", { hasText: "Add note" }).click();
  await page.waitForTimeout(400);
  expect(
    (await f.evaluate(
      (id) => Atlas.card(id)?.components?.[0]?.text,
      noteId,
    )) === "",
    "History takes the note back to before the writing",
  );
  await saved(
    (b) => b.cards[0]?.components?.[0]?.text === "",
    "the restored board",
  );
  for (let i = 0; i < 20 && (await f.evaluate(() => Atlas.unconfirmed())); i++)
    await page.waitForTimeout(250);

  const second = await page.context().newPage();
  const g = await open(second);
  const there = await g.evaluate(
    (id) => ({
      text: Atlas.card(id)?.components?.[0]?.text,
      cards: Atlas.board.cards.length,
    }),
    noteId,
  );
  expect(
    there.cards === 1 && there.text === "",
    "another page opened afterwards shows the restored board",
    there,
  );
  const rows = await history(g);
  // A restore takes the later steps off History, as it did in the page that made it.
  expect(
    rows.map((r) => r.name).join(", ") === "Add note" &&
      rows[0].when.startsWith("You · "),
    "and its History ends at the note, by you",
    rows,
  );
  await second.screenshot({ path: await shot("board-history-second-page") });
  await second.close();
};

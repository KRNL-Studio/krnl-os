/* Editing a board from a phone (KOB-89). At 390 px the owner taps a card, then its text, and
   writes there with the phone's keyboard; the Note button adds a card. Both survive a reload.
   One-finger swipes (on empty canvas and on a card) and a pinch move only the camera.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-phone.mjs --phone */

const expect = (ok, what, detail) => {
  if (!ok)
    throw new Error(
      `${what}${detail === undefined ? "" : ": " + JSON.stringify(detail)}`,
    );
  console.log("ok -", what);
};

const card = (id, x, y, text) => ({
  id,
  x,
  y,
  width: { mode: "fixed", value: 260 },
  height: { mode: "hug" },
  chrome: { background: true, border: true, fill: "white" },
  components: [{ id: "k" + id, kind: "text", text }],
  children: [],
});

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  expect(
    (page.viewportSize()?.width ?? 0) <= 400,
    "this journey runs at phone width (--phone)",
    page.viewportSize(),
  );

  const boardId = await rpc("mutation", "boards:create", {
    workspaceId,
    projectId,
    name: "Phone",
    board: JSON.stringify({
      id: "ph1",
      name: "Phone",
      flow: false,
      links: [],
      arrows: [],
      cards: [
        card("A", 0, 0, "Written on a phone"),
        card("B", 0, 220, "Stays put"),
      ],
    }),
  });
  const frame = async () => {
    for (let i = 0; i < 200; i++) {
      const f = page.frames().find((x) => x.url().includes("/canvas/"));
      if (
        f &&
        (await f
          .evaluate(() => !!document.querySelector("#viewport [data-c]"))
          .catch(() => false))
      ) {
        await page.waitForTimeout(500);
        return f;
      }
      await page.waitForTimeout(50);
    }
    throw new Error("the board did not open");
  };
  const open = async () => {
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
    return frame();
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
  const positions = (f) =>
    f.evaluate(() =>
      Atlas.board.cards.map((c) => `${c.id}@${c.x},${c.y}`).join(" "),
    );
  const centre = async (locator) => {
    const r = await locator.boundingBox();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  };

  // Real touches, one or two fingers at a time, the way a phone sends them.
  const cdp = await page.context().newCDPSession(page);
  const touch = (type, points) =>
    cdp.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: points.map(([x, y], id) => ({
        x: Math.round(x),
        y: Math.round(y),
        id,
      })),
    });
  const swipe = async (from, to) => {
    await touch("touchStart", [from]);
    for (let i = 1; i <= 8; i++) {
      await touch("touchMove", [
        [
          from[0] + ((to[0] - from[0]) * i) / 8,
          from[1] + ((to[1] - from[1]) * i) / 8,
        ],
      ]);
      await page.waitForTimeout(16);
    }
    await touch("touchEnd", []);
    await page.waitForTimeout(200);
  };
  const pinch = async ([cx, cy], from, to) => {
    await touch("touchStart", [
      [cx - from, cy],
      [cx + from, cy],
    ]);
    for (let i = 1; i <= 8; i++) {
      const d = from + ((to - from) * i) / 8;
      await touch("touchMove", [
        [cx - d, cy],
        [cx + d, cy],
      ]);
      await page.waitForTimeout(16);
    }
    await touch("touchEnd", []);
    await page.waitForTimeout(200);
  };
  const tap = async ([x, y]) => {
    await touch("touchStart", [[x, y]]);
    await touch("touchEnd", []);
    await page.waitForTimeout(250);
  };

  let f = await open();
  expect(
    await f.evaluate(() => matchMedia("(pointer: coarse)").matches),
    "the board sees a touch screen",
  );
  expect(
    await f.evaluate(
      () => !window.READONLY && document.getElementById("readonly").hidden,
    ),
    "the owner is not shown View only on a phone",
  );
  expect(
    await f
      .locator("#tools")
      .getByRole("button", { name: "Add a note" })
      .isVisible(),
    "Add a note is on screen",
  );
  expect(
    await f
      .locator("#status")
      .getByRole("button", { name: "Undo", exact: true })
      .isVisible(),
    "Undo is on screen",
  );
  expect(
    await page.getByRole("button", { name: "Canvas actions" }).isVisible(),
    "Canvas actions are on screen",
  );
  expect(
    await f.locator("#tools").isVisible(),
    "the tool bar is on screen",
  );
  // The view bar fits across the phone: nothing in it is cut off or overlapping.
  const bar = await f.evaluate(() => {
    const shown = [...document.querySelectorAll("#status > *")]
      .filter((el) => el.offsetParent)
      .map((el) => el.getBoundingClientRect());
    const overlap = shown.some(
      (r, i) => i && r.left < shown[i - 1].right - 0.5,
    );
    return {
      overlap,
      right: Math.max(...shown.map((r) => r.right)),
      width: innerWidth,
    };
  });
  expect(
    !bar.overlap && bar.right <= bar.width,
    "the view bar fits on the screen",
    bar,
  );
  // Every tool is in reach (F39, QH-14): those across the bar are on screen, More holds the rest, and the
  // controls are 44px targets.
  const tools = await f.evaluate(() => {
    const shown = [...document.querySelectorAll("#tools button")].filter((b) => b.offsetParent);
    const off = shown
      .filter((b) => { const r = b.getBoundingClientRect(); return r.left < 0 || r.right > innerWidth; })
      .map((b) => b.getAttribute("aria-label"));
    const kinds = [...document.querySelectorAll("#tools [data-tool]")].map((b) => b.dataset.tool);
    const onBar = shown.map((b) => b.dataset.tool).filter(Boolean);
    const small = [...shown, document.getElementById("toggleSide")]
      .map((b) => b.getBoundingClientRect())
      .filter((r) => r.width < 44 || r.height < 44).length;
    return { off, kinds, onBar, small };
  });
  expect(!tools.off.length, "every tool on the bar is on screen", tools.off);
  expect(!tools.small, "the tools and the inspector toggle are 44px targets", tools);
  await f.locator("#tools").getByRole("button", { name: "More to add" }).tap();
  const more = await f.evaluate(() =>
    [...document.querySelectorAll("#moreMenu [data-more-add]")]
      .filter((b) => b.offsetParent)
      .map((b) => ({ kind: b.dataset.moreAdd, h: b.getBoundingClientRect().height, in: b.getBoundingClientRect().right <= innerWidth })),
  );
  expect(
    tools.kinds.every((k) => tools.onBar.includes(k) || more.some((m) => m.kind === k)) &&
      more.every((m) => m.h >= 44 && m.in),
    "More holds every tool the bar has no room for, as 44px rows",
    { tools, more },
  );
  await shot("board-phone-more");
  await page.keyboard.press("Escape");
  await f.locator("#tools").getByRole("button", { name: "More to add" }).tap();
  const cardsBefore = await f.evaluate(() => Atlas.board.cards.length);
  await f.locator("#moreMenu").getByRole("menuitem", { name: "Code" }).tap();
  const added = await f
    .waitForFunction(() => Atlas.board.cards.some((c) => c.components?.[0]?.kind === "code"), null, { timeout: 5000 })
    .then(() => true, () => false);
  expect(added, "a tool from More adds its card");
  await f.evaluate(() => Atlas.undo());
  await f.waitForFunction((n) => Atlas.board.cards.length === n, cardsBefore, { timeout: 5000 });
  await shot("board-phone-open");

  // Swipes on empty canvas and on a card, and a pinch: the camera moves, the cards stay.
  const start = await positions(f);
  const stage = page.locator('iframe[src^="/canvas/"]');
  const box = await stage.boundingBox();
  const empty = [box.x + box.width - 30, box.y + 120];
  const cam0 = await f.evaluate(() => [camera.x, camera.y, camera.z]);
  await swipe(empty, [empty[0] - 60, empty[1] + 80]);
  const cam1 = await f.evaluate(() => [camera.x, camera.y, camera.z]);
  expect(
    cam1[0] !== cam0[0] || cam1[1] !== cam0[1],
    "a swipe on empty canvas pans",
    { cam0, cam1 },
  );
  const a = await centre(f.locator('#viewport [data-c="A"]'));
  await swipe([a.x, a.y], [a.x + 40, a.y + 90]);
  const cam2 = await f.evaluate(() => [camera.x, camera.y, camera.z]);
  expect(cam2[1] !== cam1[1], "a swipe that starts on a card pans too", {
    cam1,
    cam2,
  });
  await pinch([box.x + box.width / 2, box.y + box.height / 2], 40, 120);
  const cam3 = await f.evaluate(() => [camera.x, camera.y, camera.z]);
  expect(cam3[2] > cam2[2], "a pinch zooms", { cam2, cam3 });
  expect((await positions(f)) === start, "no card moved during the gestures", {
    start,
    now: await positions(f),
  });
  expect(
    (await f.evaluate(() => Atlas.log.length)) === 0,
    "the gestures left nothing to undo",
  );

  // A tap selects the card; a tap on its text puts the caret there and raises the keyboard.
  await f.evaluate(() => camera.fit());
  await page.waitForTimeout(300);
  await tap(Object.values(await centre(f.locator('#viewport [data-c="A"]'))));
  expect(
    (await f.evaluate(() => Atlas.sc?.id)) === "A",
    "a tap selects the card",
  );
  // Every button on the bar over the card can be reached: it wraps rather than run off the screen.
  await page.waitForTimeout(200);
  const offScreen = await f.evaluate(() =>
    [...document.querySelectorAll("#selbar button")]
      .filter((b) => b.offsetParent)
      .filter((b) => {
        const r = b.getBoundingClientRect();
        return r.left < 0 || r.right > innerWidth;
      })
      .map((b) => b.getAttribute("aria-label") || b.dataset.tip),
  );
  expect(
    !offScreen.length,
    "every button on the bar over the card is on screen",
    offScreen,
  );
  const smallOnBar = await f.evaluate(() =>
    [...document.querySelectorAll("#selbar button")]
      .filter((b) => b.offsetParent)
      .map((b) => ({ name: b.getAttribute("aria-label") || b.textContent.trim(), r: b.getBoundingClientRect() }))
      .filter(({ r }) => r.width < 44 || r.height < 44)
      .map(({ name, r }) => `${name} ${Math.round(r.width)}x${Math.round(r.height)}`),
  );
  expect(!smallOnBar.length, "every button on the bar over the card is a 44px target", smallOnBar);
  const text = f.locator('#viewport [data-c="A"] [data-edit="text"]');
  await tap(Object.values(await centre(text)));
  expect(
    await f.evaluate(
      () =>
        !!document.activeElement?.isContentEditable &&
        !!document.activeElement.closest('[data-c="A"]'),
    ),
    "a second tap on its text starts writing",
  );
  await page.keyboard.press("End");
  await page.keyboard.type(", then saved");
  await shot("board-phone-writing");
  /* Empty canvas as it is now: the bar over the selected card (three rows of 44px targets) covers the top of the
     window, where the swipes began. */
  const clear = await f.evaluate(() => {
    for (let y = innerHeight - 160; y > 40; y -= 16)
      for (const x of [innerWidth - 24, 24]) {
        const el = document.elementFromPoint(x, y);
        if (el?.closest("#stage") && !el.closest("[data-c], [data-arrow], [data-frame], .adder, .dot, .rz, .grip")) return [x, y];
      }
    return null;
  });
  expect(!!clear, "there is empty canvas to tap", clear);
  await tap([box.x + clear[0], box.y + clear[1]]);
  expect(
    await f.evaluate(
      () => !document.activeElement?.isContentEditable && !Atlas.sc,
    ),
    "a tap on empty canvas stops writing and clears the selection",
  );
  expect(
    (await f.evaluate(() => Atlas.component("A", "kA").text)) ===
      "Written on a phone, then saved",
    "the words are in the card",
  );

  // The Note button adds a card in view and starts writing in it.
  const before = await f.evaluate(() => Atlas.board.cards.length);
  await f.locator("#tools").getByRole("button", { name: "Add a note" }).tap();
  await page.waitForTimeout(300);
  expect(
    (await f.evaluate(() => Atlas.board.cards.length)) === before + 1,
    "Add a note adds a card",
  );
  expect(
    await f.evaluate(() => !!document.activeElement?.isContentEditable),
    "the new note is ready to write in",
  );
  await page.keyboard.type("Added from my phone");
  await tap(empty);
  await shot("board-phone-note");

  await saved(
    (b) =>
      b.cards.find((c) => c.id === "A").components[0].text ===
        "Written on a phone, then saved" &&
      b.cards.some((c) => c.components?.[0]?.text === "Added from my phone"),
    "the edit and the note",
  );

  // Both are there after a reload, and nothing else moved.
  f = await open();
  expect(
    (await f.evaluate(() => Atlas.component("A", "kA").text)) ===
      "Written on a phone, then saved",
    "the edit survives a reload",
  );
  expect(
    await f.evaluate(() =>
      Atlas.board.cards.some(
        (c) => c.components?.[0]?.text === "Added from my phone",
      ),
    ),
    "the note survives a reload",
  );
  expect(
    (await f.evaluate(() =>
      Atlas.board.cards
        .filter((c) => c.id === "A" || c.id === "B")
        .map((c) => `${c.id}@${c.x},${c.y}`)
        .join(" "),
    )) === start,
    "A and B are where they started",
  );
  await shot("board-phone-reloaded");
};

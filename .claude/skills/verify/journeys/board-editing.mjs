/* Editing a board without hunting for it (KOB-75, from the Boards audit): bold that saves (KOB-92),
   Undo and Redo one click from the canvas (KOB-95), connecting cards from the keyboard (KOB-98), a
   label on an arrow (KOB-103), zoom to the selection (KOB-111), zoom buttons that say when they can
   go no further (KOB-113) and an SVG refused in plain words (KOB-99). Each is read back from the
   board's model, and the saved ones from the server after a reload.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-editing.mjs */

const expect = (ok, what, detail) => {
  if (!ok)
    throw new Error(
      `${what}${detail === undefined ? "" : ": " + JSON.stringify(detail)}`,
    );
  console.log("ok -", what);
};

const card = (id, x, y, components) => ({
  id,
  x,
  y,
  width: { mode: "fixed", value: 300 },
  height: { mode: "hug" },
  chrome: { background: true, border: true, fill: "white" },
  components,
  children: [],
});

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const meta = process.platform === "darwin" ? "Meta" : "Control";
  const frame = async () => {
    for (let i = 0; i < 200; i++) {
      const f = page.frames().find((x) => x.url().includes("/canvas/"));
      if (
        f &&
        (await f
          .evaluate(() => !!document.querySelector("#viewport [data-c]"))
          .catch(() => false))
      ) {
        await page.waitForTimeout(400);
        return f;
      }
      await page.waitForTimeout(50);
    }
    throw new Error("the board did not open");
  };
  const open = async () => {
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
    const f = await frame();
    await page.locator('iframe[src^="/canvas/"]').focus();
    await f.evaluate(() => document.body.focus());
    return f;
  };
  // The snapshot is written a moment after the server confirms the last change.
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
  const html = (f, cardId) =>
    f.evaluate(
      (id) =>
        document.querySelector(`#viewport [data-c="${id}"] [data-edit="text"]`)
          .innerHTML,
      cardId,
    );
  const hint = (f) =>
    f.evaluate(() => document.getElementById("hint").textContent);

  const boardId = await rpc("mutation", "boards:create", {
    workspaceId,
    projectId,
    name: "Editing",
    board: JSON.stringify({
      id: "ed1",
      name: "Editing",
      flow: false,
      links: [],
      arrows: [],
      cards: [
        card("A", 0, 0, [{ id: "ka", kind: "text", text: "Format this" }]),
        card("B", 420, 0, [{ id: "kb", kind: "text", text: "Target" }]),
        card("D", 0, 260, [
          { id: "kd", kind: "bullets", items: ["A list line"] },
          { id: "ki", kind: "image" },
        ]),
        card("C", 2600, 1800, [{ id: "kc", kind: "text", text: "Far away" }]),
      ],
    }),
  });
  let f = await open();

  // KOB-95: Undo and Redo are on the view bar, named with their keys, and off with nothing to undo.
  const undo = f
    .locator("#status")
    .getByRole("button", { name: "Undo", exact: true });
  const redo = f
    .locator("#status")
    .getByRole("button", { name: "Redo", exact: true });
  expect(
    (await undo.isDisabled()) && (await redo.isDisabled()),
    "Undo and Redo start off on a new board",
  );
  expect(
    (await undo.getAttribute("data-tip")).includes(
      meta === "Meta" ? "⌘ Z" : "Ctrl+Z",
    ),
    "Undo names its key",
    await undo.getAttribute("data-tip"),
  );

  // KOB-92: Ctrl+B on selected words, then leaving the card, keeps them bold.
  await f.evaluate(() => Atlas.select("A", null));
  await page.keyboard.press("Enter");
  await page.waitForTimeout(150);
  await page.keyboard.press(`${meta}+a`);
  await page.keyboard.press(`${meta}+b`);
  await page.waitForTimeout(150);
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  expect(
    /<b>Format this<\/b>/.test(await html(f, "A")),
    "the words are bold after leaving the card",
    await html(f, "A"),
  );
  expect(
    !(await undo.isDisabled()),
    "Undo is on once there is something to undo",
  );
  await saved(
    (b) =>
      b.cards.find((c) => c.id === "A").components[0].marks?.r?.[0]?.[2] ===
      "b",
    "bold",
  );
  await shot("board-editing-bold");

  // In a list line the board keeps no bold, so Ctrl+B does nothing there rather than vanish later.
  await f.evaluate(() => Atlas.select("D", "kd"));
  await f.locator('#viewport [data-c="D"] [data-edit="items.0"]').click();
  await page.keyboard.press(`${meta}+a`);
  await page.keyboard.press(`${meta}+b`);
  await page.waitForTimeout(150);
  expect(
    !/<b>/.test(
      await f.evaluate(
        () =>
          document.querySelector('#viewport [data-c="D"] [data-edit="items.0"]')
            .innerHTML,
      ),
    ),
    "Ctrl+B does not style a list line",
  );
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");

  // After a reload the word is still bold; Undo takes it off and Redo puts it back, one click each.
  f = await open();
  expect(
    /<b>Format this<\/b>/.test(await html(f, "A")),
    "bold survives a reload",
  );
  await f
    .locator("#status")
    .getByRole("button", { name: "Undo", exact: true })
    .click();
  await page.waitForTimeout(300);
  expect(
    !/<b>/.test(await html(f, "A")) &&
      (await html(f, "A")).includes("Format this"),
    "Undo takes the bold off and keeps the words",
  );
  await f
    .locator("#status")
    .getByRole("button", { name: "Redo", exact: true })
    .click();
  await page.waitForTimeout(300);
  expect(
    /<b>Format this<\/b>/.test(await html(f, "A")),
    "Redo puts the bold back",
  );
  await saved(
    (b) =>
      b.cards.find((c) => c.id === "A").components[0].marks?.r?.length === 1,
    "bold after redo",
  );

  // KOB-98: from the keyboard, select A, press C, step to B with the arrows, Enter.
  await f.evaluate(() => Atlas.select("A", null));
  await page.waitForTimeout(200);
  const connectTitle = await f
    .locator("#selbar [data-connectto]")
    .getAttribute("data-tip");
  expect(
    connectTitle === "Connect to another card (C)",
    "the bar names the connect key",
    connectTitle,
  );
  await page.keyboard.press("c");
  await page.waitForTimeout(200);
  const outlined = await f.evaluate(() => ({
    from: document.querySelector(".connect-from")?.dataset.c,
    to: document.querySelector(".connect-to")?.dataset.c,
  }));
  expect(
    outlined.from === "A" && !!outlined.to,
    "both cards are outlined while connecting",
    outlined,
  );
  await shot("board-editing-connecting");
  for (
    let i = 0;
    i < 4 &&
    (await f.evaluate(
      () => document.querySelector(".connect-to")?.dataset.c,
    )) !== "B";
    i++
  ) {
    await page.keyboard.press(i < 2 ? "ArrowRight" : "ArrowUp");
    await page.waitForTimeout(100);
  }
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  const arrow = await f.evaluate(() =>
    (Atlas.board.arrows || []).find(
      (a) => a.from.cardId === "A" && a.to.cardId === "B",
    ),
  );
  expect(!!arrow, "Enter draws the arrow from A to B");
  expect(
    !(await f.evaluate(
      () => !!document.querySelector(".connect-from, .connect-to"),
    )),
    "the outlines go once it is drawn",
  );

  // KOB-103: Enter on a selected arrow opens its label; the label shows on the arrow, saves and undoes.
  await f.evaluate((id) => {
    Atlas.picked.clear();
    Atlas.sel = { cardId: null, cmpId: null, arrowId: id };
    Atlas.emit();
  }, arrow.id);
  await page.waitForTimeout(200);
  expect(
    (await f
      .locator("#selbar")
      .getByRole("button", { name: "Label arrow" })
      .count()) === 1,
    "the bar over an arrow offers Label arrow",
  );
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  expect(
    (await f.evaluate(() => document.activeElement?.id)) === "arrowLabel",
    "Enter puts the caret in the arrow label",
  );
  await page.keyboard.type("depends on");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  expect(
    (await f.evaluate(
      () => document.querySelector("#wires .wirelabel")?.textContent,
    )) === "depends on",
    "the label shows on the arrow",
  );
  await shot("board-editing-label");
  await saved(
    (b) => b.arrows.some((a) => a.label === "depends on"),
    "arrow label",
  );
  f = await open();
  expect(
    (await f.evaluate(
      () => document.querySelector("#wires .wirelabel")?.textContent,
    )) === "depends on",
    "the label survives a reload",
  );
  await f
    .locator("#status")
    .getByRole("button", { name: "Undo", exact: true })
    .click();
  await page.waitForTimeout(300);
  expect(
    await f.evaluate(() => !Atlas.board.arrows.some((a) => a.label)),
    "Undo takes the label off",
  );
  await f
    .locator("#status")
    .getByRole("button", { name: "Redo", exact: true })
    .click();
  await page.waitForTimeout(300);
  expect(
    await f.evaluate(() =>
      Atlas.board.arrows.some((a) => a.label === "depends on"),
    ),
    "Redo puts it back",
  );

  // KOB-111: Shift+2 fits the selected card, wherever the camera was. Only the camera moves.
  await f.evaluate(() => {
    Atlas.select("C", null);
    camera.fit();
  });
  await page.waitForTimeout(200);
  const before = await f.evaluate(() => ({
    z: camera.z,
    c: [Atlas.card("C").x, Atlas.card("C").y],
  }));
  expect(
    (await f.locator("#selbar [data-zoomsel]").getAttribute("data-tip")) ===
      "Zoom to selection (Shift+2)",
    "the bar names the zoom key",
  );
  await page.keyboard.press("Shift+2");
  await page.waitForTimeout(300);
  const after = await f.evaluate(() => {
    const r = document
      .querySelector('#viewport [data-c="C"]')
      .getBoundingClientRect();
    return {
      z: camera.z,
      inside:
        r.left >= 0 &&
        r.top >= 0 &&
        r.right <= innerWidth &&
        r.bottom <= innerHeight,
      c: [Atlas.card("C").x, Atlas.card("C").y],
    };
  });
  expect(
    after.z > before.z && after.inside,
    "the selected card fills the view",
    { before, after },
  );
  expect(
    after.c[0] === before.c[0] && after.c[1] === before.c[1],
    "the card did not move",
  );
  await shot("board-editing-zoomsel");

  // KOB-113: zoomed all the way out, Zoom out is off and its key says why.
  for (
    let i = 0;
    i < 20 && !(await f.locator('#status [data-act="zoomOut"]').isDisabled());
    i++
  ) {
    await f.locator('#status [data-act="zoomOut"]').click();
  }
  const floor = await f.evaluate(() => camera.z);
  expect(
    (await f.locator('#status [data-act="zoomOut"]').isDisabled()) &&
      floor <= 0.15,
    "Zoom out turns off at the floor",
    floor,
  );
  await f.evaluate(() => document.body.focus());
  await page.keyboard.press(`${meta}+Minus`);
  await page.waitForTimeout(100);
  expect(
    (await hint(f)) === "Zoomed out as far as it goes" &&
      (await f.evaluate(() => camera.z)) === floor,
    "the key says the floor is reached and never zooms in",
    await hint(f),
  );

  // KOB-99: an SVG from the picker is refused in plain words, and nothing is stored.
  await f.evaluate(() => {
    camera.fit();
    Atlas.select("D", "ki");
  });
  await page.waitForTimeout(300);
  const accept = await f.evaluate(() => {
    let seen = "";
    const real = HTMLInputElement.prototype.click;
    HTMLInputElement.prototype.click = function () {
      seen = this.accept;
      HTMLInputElement.prototype.click = real;
    };
    chooseImageFor("D", "ki");
    return seen;
  });
  expect(
    !accept.includes("svg") && accept.includes("image/png"),
    "the picker offers only the images a board keeps",
    accept,
  );
  const kept = await f.evaluate(async () =>
    writeImage(
      new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], "a.svg", {
        type: "image/svg+xml",
      }),
    ),
  );
  expect(
    kept === null &&
      (await hint(f)).startsWith("SVG images can't go on a canvas"),
    "an SVG is refused, saying what to use",
    await hint(f),
  );
  expect(
    await f.evaluate(() => !Atlas.component("D", "ki").media),
    "the image part stays empty",
  );
};

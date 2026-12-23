/* Find on this canvas (KOB-102). On a 2,000-card board only the cards near the view are in the
   page, so the browser's own Find misses the rest. The Find button and Ctrl+F (⌘F on a Mac) find
   a word in a card far off screen, in a card inside another card, and without its accents, and
   choosing a result brings that card into view and selects it, after a reload too.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/board-find.mjs
   and again with --phone (390 px): there the box closes on a choice, to show the card. */

const expect = (ok, what, detail) => {
  if (!ok)
    throw new Error(
      `${what}${detail === undefined ? "" : ": " + JSON.stringify(detail)}`,
    );
  console.log("ok -", what);
};

const N = 2000;
const FAR = "b1777"; // far from where the board opens: never mounted at first
const HOLDER = "b1500"; // holds a card of its own
const INNER = "inner1";

function boardOf() {
  const cols = Math.ceil(Math.sqrt(N * 1.6));
  const cards = [];
  for (let i = 0; i < N; i++) {
    const text =
      i === 1777
        ? "The quarterly Zanzibarquill estimate, revised."
        : i === 42
          ? "Notes from the Café crème meeting"
          : `Card ${i + 1} says something ordinary.`;
    cards.push({
      id: `b${i}`,
      x: (i % cols) * 460,
      y: Math.floor(i / cols) * 300,
      width: { mode: "fixed", value: 380 },
      height: { mode: "hug" },
      chrome: { background: true, border: true, fill: "white" },
      components: [
        { id: `h${i}`, kind: "headline", text: `Card ${i + 1}` },
        { id: `t${i}`, kind: "text", text },
      ],
      children: [],
    });
  }
  cards[1500].children.push({
    id: INNER,
    x: 0,
    y: 0,
    width: { mode: "fixed", value: 300 },
    height: { mode: "hug" },
    chrome: { background: true, border: true, fill: "sky" },
    components: [
      {
        id: "ik",
        kind: "bullets",
        items: ["first point", "an Okapifjord sighting"],
      },
    ],
    children: [],
  });
  return {
    id: "findboard",
    name: "Find 2000",
    flow: false,
    links: [],
    arrows: [],
    cards,
  };
}

export default async ({ page, url, state, rpc, shot }) => {
  const { workspaceId, projectId } = state.ids;
  const phone = (page.viewportSize()?.width ?? 1365) <= 640;
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  const boardId = await rpc("mutation", "boards:create", {
    workspaceId,
    projectId,
    name: "Find 2000",
    board: JSON.stringify(boardOf()),
  });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  const open = async () => {
    await page.goto(url(`/w/${workspaceId}/p/${projectId}/boards/${boardId}`));
    for (let i = 0; i < 400; i++) {
      const f = page.frames().find((x) => x.url().includes("/canvas/"));
      if (
        f &&
        (await f
          .evaluate(
            () =>
              !!(
                window.Atlas?.board?.cards.length > 1000 &&
                document.querySelector("#viewport [data-c]")
              ),
          )
          .catch(() => false))
      ) {
        await page.waitForTimeout(500);
        return f;
      }
      await page.waitForTimeout(50);
    }
    throw new Error("the board did not open");
  };
  // A board opens fitted, with every card in view. At 100% by the first card, as a person works,
  // only the cards near the view are in the page.
  const home = async (f) => {
    await f.evaluate(() => {
      camera.z = 1;
      camera.x = 120;
      camera.y = 90;
      camera.apply();
    });
    await page.waitForTimeout(300);
  };
  const mounted = (f, id) =>
    f.evaluate(
      (cid) => document.querySelectorAll(`#viewport [data-c="${cid}"]`).length,
      id,
    );
  const onScreen = (f, id) =>
    f.evaluate((cid) => {
      const r = document
        .querySelector(`#viewport [data-c="${cid}"]`)
        ?.getBoundingClientRect();
      return (
        !!r &&
        r.width > 0 &&
        r.left >= 0 &&
        r.top >= 0 &&
        r.right <= innerWidth &&
        r.bottom <= innerHeight
      );
    }, id);
  const results = (f) => f.locator('#findList [role="option"]');

  // 1. The far card is not in the page, so a browser's Find could not reach it.
  let f = await open();
  await home(f);
  expect(
    (await mounted(f, FAR)) === 0,
    "the far card is not mounted where the board opens",
  );
  expect(
    !(await f.evaluate(() =>
      document.body.innerText.includes("Zanzibarquill"),
    )),
    "its word is nowhere in the page",
  );

  // 2. The Find button, named with its key.
  const button = f
    .locator("#status")
    .getByRole("button", { name: "Find on this canvas" });
  expect(
    await button.isVisible(),
    "the view bar has a Find on this canvas button",
  );
  const title = await button.getAttribute("data-tip");
  expect(
    title === `Find on this canvas (${mod === "Meta" ? "⌘ F" : "Ctrl+F"})`,
    "its tooltip names the key",
    title,
  );
  if (phone) {
    // The bar and every button in it: a button can spill out of a bar that itself fits.
    const bar = await f.evaluate(() => {
      const el = document.getElementById("status"),
        r = el.getBoundingClientRect();
      const out = [...el.querySelectorAll("button")]
        .filter(
          (b) =>
            b.offsetParent &&
            (b.getBoundingClientRect().right > r.right ||
              b.getBoundingClientRect().left < r.left),
        )
        .map((b) => b.getAttribute("aria-label") || b.textContent);
      return { left: r.left, right: r.right, w: innerWidth, out };
    });
    expect(
      bar.left >= 0 && bar.right <= bar.w && !bar.out.length,
      "the view bar and its buttons fit across the phone",
      bar,
    );
  }

  await button.click();
  const input = f.getByRole("combobox", { name: "Find on this canvas" });
  await input.waitFor();
  expect(
    await input.evaluate((el) => el === document.activeElement),
    "the box opens with the caret in it",
  );
  await input.fill("zanzibarQUILL");
  await page.waitForTimeout(150);
  expect(
    (await f.locator("#findCount").textContent()) === "1 card",
    "one card matches, whatever the case",
    await f.locator("#findCount").textContent(),
  );
  expect(
    (await results(f).first().innerHTML()).includes(
      "<mark>Zanzibarquill</mark>",
    ),
    "the result shows the word, marked",
  );
  await shot("board-find-result");

  if (phone) await results(f).first().click();
  else await input.press("Enter");
  await page.waitForTimeout(500);
  const picked = await f.evaluate(() => ({
    sel: Atlas.sel.cardId,
    z: camera.z,
  }));
  expect(picked.sel === FAR, "choosing the result selects that card", picked);
  expect(
    (await mounted(f, FAR)) === 1 && (await onScreen(f, FAR)),
    "the card is brought into view",
  );
  expect(picked.z >= 0.5, "at a size that can be read", picked.z);
  if (phone)
    expect(
      await f.locator("#find").isHidden(),
      "on a phone the box closes to show the card",
    );
  else {
    await input.press("Escape");
    expect(await f.locator("#find").isHidden(), "Escape closes the box");
  }
  await shot("board-find-chosen");

  // 3. After a reload, the named key: Ctrl+F, a word in a card inside another card.
  f = await open();
  await home(f);
  expect(
    (await mounted(f, HOLDER)) === 0,
    "after a reload the card holding the inner one is off screen",
  );
  if (phone)
    await f
      .locator("#status")
      .getByRole("button", { name: "Find on this canvas" })
      .click();
  else {
    await page.locator('iframe[src^="/canvas/"]').focus();
    await f.evaluate(() => document.body.focus());
    await page.keyboard.press(`${mod}+f`);
  }
  await page.waitForTimeout(200);
  expect(
    await f.locator("#find").isVisible(),
    phone ? "the button opens Find again" : "Ctrl+F opens Find",
  );
  await f
    .getByRole("combobox", { name: "Find on this canvas" })
    .fill("okapifjord");
  await page.waitForTimeout(150);
  expect(
    (await results(f).count()) === 1,
    "the word in the inner card is found",
  );
  const row = await results(f).first().innerText();
  expect(
    row.includes("Okapifjord") && row.includes("first point"),
    "the result shows the line and which card it is in",
    row,
  );
  await results(f).first().click();
  await page.waitForTimeout(500);
  const inner = await f.evaluate((id) => Atlas.sel.cardId === id, INNER);
  expect(inner, "choosing it selects the inner card");
  expect(
    (await mounted(f, HOLDER)) === 1 && (await onScreen(f, HOLDER)),
    "the card holding it is brought into view",
  );
  expect(
    (await mounted(f, INNER)) === 1,
    "the inner card is drawn once, inside its holder",
  );

  // 4. Without accents, and two words anywhere in a card.
  if (await f.locator("#find").isHidden())
    await f
      .locator("#status")
      .getByRole("button", { name: "Find on this canvas" })
      .click();
  const box = f.getByRole("combobox", { name: "Find on this canvas" });
  await box.fill("cafe creme");
  await page.waitForTimeout(150);
  expect(
    (await results(f).count()) === 1 &&
      (await results(f).first().innerText()).includes("Café crème"),
    "a search without accents finds the accented words",
  );
  await box.fill("ordinary card");
  await page.waitForTimeout(150);
  const many = await f.locator("#findCount").textContent();
  expect(many === `${N - 2} cards`, "every card with both words matches", many);
  expect(
    (await results(f).count()) === 50 &&
      /more/.test(await f.locator("#findList .fmore").textContent()),
    "fifty are listed, and it says how many more",
  );
  await box.fill("nothing like this anywhere");
  await page.waitForTimeout(150);
  expect(
    (await f.locator("#findCount").textContent()) === "No cards",
    "a search that finds nothing says so",
  );
  await shot("board-find-none");

  // 5. Finding changes nothing on the board.
  const b = JSON.parse((await rpc("query", "boards:load", { boardId })).board);
  expect(
    b.cards.length === N &&
      b.cards[1777].x === boardOf().cards[1777].x &&
      b.cards[1777].y === boardOf().cards[1777].y,
    "no card moved",
  );
  expect(!errors.length, "no page errors", errors);
};

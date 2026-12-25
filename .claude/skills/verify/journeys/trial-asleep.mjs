import assert from "node:assert/strict";

/* A tab left open on a trial in KRNL Cloud that goes to sleep (docs/cloud.md, "Trials that sleep"). The gateway is
   played here: while the workspace sleeps it closes the live socket and answers a timer's request with 503, which
   is one for live updates or one that carries x-krnl-background. Any other request wakes it.
   1. Nobody touches the page for six minutes: whatever it still asks for says that nobody asked.
   2. The workspace sleeps: the page stays as it was, with no error, and does not wake it.
   3. The pointer moves: the page wakes it and shows what changed meanwhile.
   4. A message sent to a sleeping workspace is held for the wake and saved once.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/trial-asleep.mjs
   (and --phone). */
const ASLEEP = {
  status: 503,
  headers: { "x-krnl-asleep": "1", "retry-after": "60" },
  json: { error: { code: "waking" } },
};

export default async ({ page, url, state, settle, shot, rpc }) => {
  let asleep = false;
  let sockets = [];
  const woke = [];
  const unmarked = [];
  await page.clock.install();
  await page.routeWebSocket(/\/realtime\//, (ws) => {
    if (asleep) return void ws.close();
    ws.connectToServer();
    sockets.push(ws);
  });
  await page.route("**/api/**", async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    const timer =
      "x-krnl-background" in request.headers() ||
      path === "/api/realtime-token" ||
      path.startsWith("/realtime/");
    if (!timer) unmarked.push(path);
    if (asleep && timer) return route.fulfill(ASLEEP);
    if (asleep) {
      woke.push(path);
      asleep = false;
    }
    return route.continue();
  });
  const sleep = async () => {
    asleep = true;
    for (const ws of sockets) await ws.close();
    sockets = [];
  };
  const message = (body) =>
    rpc("mutation", "messages:send", { channelId: state.ids.channelId, body });
  const saved = async (body) => {
    const paginationOpts = { numItems: 20, cursor: null };
    const feed = await rpc("query", "messages:list", {
      channelId: state.ids.channelId,
      paginationOpts,
    });
    return feed.page.filter((m) => m.message.body === body).length;
  };

  await page.goto(url(state.routes.chat));
  await settle();
  const box = page.getByRole("textbox", { name: "Message #launch" });
  await box.waitFor();

  await page.clock.runFor("06:00");
  unmarked.length = 0;
  const first = `Seen by nobody ${Date.now()}`;
  await message(first);
  await page.getByText(first).first().waitFor();
  assert.deepEqual(
    unmarked,
    [],
    "a page that nobody is at sent what looks like a person",
  );

  await sleep();
  const missed = `Written meanwhile ${Date.now()}`;
  await message(missed);
  await page.clock.runFor("10:00");
  assert.deepEqual(woke, [], "a forgotten tab woke the workspace");
  assert.equal(await page.getByText(missed).count(), 0);
  assert.ok(
    (await box.isVisible()) &&
      (await page.getByText(first).first().isVisible()),
    "the page did not stay as it was",
  );
  await shot("trial-asleep");

  await page.mouse.move(200, 200);
  await page.mouse.move(220, 240);
  await page.getByText(missed).first().waitFor();
  assert.equal(woke.length, 1);
  await shot("trial-awake");

  await sleep();
  const sent = `Sent to a sleeper ${Date.now()}`;
  await box.fill(sent);
  // It shows at once, and is saved when the core has answered.
  const answered = page.waitForResponse(
    (r) => r.ok() && r.request().postData()?.includes("messages:deliver"),
  );
  // On a phone Enter starts a new line.
  if (page.viewportSize().width === 390)
    await page.getByRole("button", { name: "Send", exact: true }).click();
  else await box.press("Enter");
  await page.clock.runFor("00:05");
  await page.getByText(sent).first().waitFor();
  await answered;
  assert.equal(await saved(sent), 1, "the message was not saved once");
  await shot("trial-sent");
};

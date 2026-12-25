// Nothing a person can press leads nowhere: what cannot be used here is greyed out and says why, and an Inbox
// item's button names the page that it opens. KRNL Cloud's own answers are stood in for, as in spaces-cloud.mjs.
const phone = process.argv.includes("--phone");

export default async ({ page, url, state, settle, shot, person, rpc }) => {
  const w = state.ids.workspaceId;
  let cloud = false;
  await page.route("**/api/rpc", async (route) => {
    const calls = route.request().postDataJSON()?.calls ?? [];
    const res = await route.fetch();
    const body = await res.json().catch(() => null);
    const results = body?.results ?? body;
    if (Array.isArray(results))
      calls.forEach((call, i) => {
        const value = results[i]?.value;
        if (cloud && call.path === "workspaces:get" && value)
          value.cloudPlan = "team";
        // The app's own errors are a notice with no page of its own.
        if (
          call.path === "inbox:list" &&
          Array.isArray(value) &&
          value.length &&
          !call.args.done
        )
          value.unshift({
            ...value[0],
            n: {
              _id: "errs",
              _creationTime: Date.now(),
              kind: "errors",
              title: "The app hit 4 errors",
              preview: "Two pages would not open.",
            },
            source: { key: "errs", name: "KRNL OS", kind: "workspace" },
            actor: null,
            projectId: undefined,
            threadId: undefined,
          });
      });
    await route.fulfill({ response: res, json: body });
  });
  const say = (ok, what) => {
    if (!ok) throw new Error(what);
  };

  // Someone speaks to the owner in a chat, so there is something to open.
  const bea = await person("bea");
  const { display } = await rpc("mutation", "rooms:createCode", {
    workspaceId: w,
  });
  await bea.rpc("mutation", "rooms:enter", { code: display });
  const { me } = await rpc("query", "workspaces:get", { workspaceId: w });
  const members = await rpc("query", "members:list", { workspaceId: w });
  const hers = members.find((m) => (m.member ?? m)._id !== me._id);
  await rpc("mutation", "members:setAccess", {
    memberId: (hers.member ?? hers)._id,
    perms: {
      chat: "edit",
      issues: "edit",
      docs: "edit",
      boards: "comment",
      agents: "view",
    },
  });
  await bea.rpc("mutation", "messages:send", {
    channelId: state.ids.channelId,
    body: `<@${me._id}> is the pier list final?`,
  });

  await page.goto(url(state.routes.inbox));
  await settle();
  const row = (name) => page.getByRole("row").filter({ hasText: name }).first();
  // A press that finds nothing fails in seconds, not half a minute.
  page.setDefaultTimeout(8000);
  await row("The app hit 4 errors").click();
  const off = page.getByRole("button", { name: "Open", exact: true });
  await off.waitFor();
  say(await off.isDisabled(), "an item with no page has a live button");
  await page
    .getByText("All of it is here. There is no page to open.")
    .waitFor();
  await shot("inbox-no-page");
  await page.goto(url(state.routes.inbox));
  await settle();
  await row("pier list").click();
  await page.getByRole("button", { name: "Open the chat" }).click();
  await page.waitForURL(/\/chat\//);
  await page.getByText("is the pier list final?").first().waitFor();
  await shot("open-the-chat");

  const menu = async (name) => {
    // On a phone it is over the projects.
    await page.goto(url(`/w/${w}/${phone ? "projects" : "today"}`));
    await settle();
    await page
      .getByRole("button", { name: /^Workspace: / })
      .first()
      .click();
    await page.getByRole(/** a popup or a sheet */ "menuitem", { name: "Add…" }).click();
    await page.getByRole("menuitem", { name: /Join with a code/ }).waitFor();
    await shot(name);
  };
  await menu("menu-own-server");
  await page.keyboard.press("Escape");
  cloud = true;
  await menu("menu-cloud");
  const join = page.getByRole("menuitem", { name: /Join with a code/ });
  const cut = await page
    .getByRole("menuitem")
    .locator("span.truncate")
    .evaluateAll((words) => words.filter((w) => w.scrollWidth > w.clientWidth).map((w) => w.textContent));
  say(!cut.length, `the menu cuts off ${cut.join(", ")}`);
  say(
    (await join.getAttribute("aria-disabled")) === "true",
    "a code can be entered on KRNL Cloud",
  );
  await join.click({ force: true });
  say(!/\/join/.test(page.url()), "a greyed out row went somewhere");
  if (phone) return;
  // The first closes "Add…", and the next one the menu.
  await page.keyboard.press("Escape");
  await join.waitFor({ state: "detached" });
  await page.keyboard.press("Escape");
  await page.getByRole("menu").first().waitFor({ state: "detached" });
  await page.keyboard.press("ControlOrMeta+k");
  await page.getByRole("combobox").fill("join");
  await page.getByText("KRNL Cloud invites people by email.").waitFor();
  await shot("find-cloud");
};

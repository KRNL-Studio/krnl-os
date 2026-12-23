import assert from "node:assert/strict";

/* No toast covers a button in an open dialog (KOB-118). On a phone a dialog is a bottom sheet with its buttons at
   the bottom, and toasts once lay over them. Settings > Room codes > New code > An agent, then Create agent invite
   with a core that refuses raises an error toast while the dialog stays open. Its box must not overlap any button in
   the dialog. On a computer toasts stay bottom right and stack. On a phone one shows, bottom centre, risen above the
   whole sheet (spec 3.17). Run it with and without --phone. */

const REFUSED = "No more agents can join for now";

const overlaps = (a, b) =>
  a.x < b.x + b.width &&
  b.x < a.x + a.width &&
  a.y < b.y + b.height &&
  b.y < a.y + a.height;

export default async ({ page, url, state, settle, shot }) => {
  assert.equal(state.preview, false, "needs the real local app");
  const phone = (page.viewportSize()?.width ?? 1280) < 500;
  await page.goto(url(`${state.routes.settings}/codes`));
  await settle();
  // The toolbar has New code, and so does the empty list below it.
  await page.getByRole("button", { name: "New code" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  // A segmented control: its choices are radios.
  await dialog.getByRole("radio", { name: "An agent" }).click();
  const make = dialog.getByRole("button", { name: "Create agent invite" });
  assert.ok(await make.isDisabled(), "it waits for a name");
  const name = dialog.getByRole("textbox", { name: "Agent name" });
  await name.pressSequentially("Night watch");
  assert.equal(await name.inputValue(), "Night watch");
  await page.route("**/api/rpc", async (route) => {
    const { calls } = route.request().postDataJSON();
    if (!calls.some((c) => c.path === "keys:startPairing")) return route.continue();
    await route.fulfill({ json: { results: calls.map(() => ({ status: "error", errorMessage: REFUSED, errorData: REFUSED })) } });
  });

  // Twice. On a computer the two stack and the room taken grows with them. On a phone the second takes the first one's place.
  const toast = page
    .locator('[data-sonner-toast][data-visible="true"]:not([data-removed="true"])')
    .filter({ hasText: REFUSED });
  await make.click();
  await toast.waitFor();
  await make.click();
  await page.waitForFunction(
    ([words, count]) =>
      [...document.querySelectorAll('[data-sonner-toast][data-visible="true"]:not([data-removed="true"])')].filter((t) =>
        t.textContent.includes(words),
      ).length === count,
    [REFUSED, phone ? 1 : 2],
  );
  await toast.first().evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
  await shot(phone ? "toast-over-dialog-phone" : "toast-over-dialog");

  const toasts = await page
    .locator("[data-sonner-toast]")
    .evaluateAll((all) =>
      all
        .filter((t) => t.getAttribute("data-removed") !== "true" && t.getAttribute("data-visible") !== "false")
        .map((t) => t.getBoundingClientRect().toJSON()),
    );
  assert.equal(toasts.length, phone ? 1 : 2, "how many show");
  const buttons = await dialog
    .getByRole("button")
    .evaluateAll((all) =>
      all
        .filter((b) => b.getClientRects().length)
        .map((b) => ({
          name: b.textContent?.trim() || b.getAttribute("aria-label"),
          box: b.getBoundingClientRect().toJSON(),
        })),
    );
  assert.ok(
    buttons.some((b) => b.name === "Create agent invite"),
    "the dialog keeps its main button",
  );
  for (const t of toasts)
    for (const b of buttons)
      assert.ok(
        !overlaps(t, b.box),
        `a toast covers ${b.name}: ${JSON.stringify(t)} over ${JSON.stringify(b.box)}`,
      );

  const box = toasts[0];
  const size = page.viewportSize();
  if (phone) {
    const sheet = await dialog.evaluate((d) => d.getBoundingClientRect().toJSON());
    for (const t of toasts)
      assert.ok(
        t.y + t.height <= sheet.y,
        `on a phone toasts rise above the sheet: ${JSON.stringify(t)} over the sheet at ${sheet.y}`,
      );
    const middle = box.x + box.width / 2;
    assert.ok(
      Math.abs(middle - size.width / 2) <= 2,
      `on a phone toasts are centred, not at ${box.x} wide ${box.width}`,
    );
  }
  else
    assert.ok(
      box.y > size.height / 2 && box.x > size.width / 2,
      `on a computer toasts stay bottom right, not at ${box.x},${box.y}`,
    );

  // The dialog gives the room back once the toasts have gone.
  await page.waitForFunction(
    () => {
      const room = getComputedStyle(document.documentElement).getPropertyValue("--toast-room").trim();
      return !document.querySelector("[data-sonner-toast]") && (room === "" || room === "0px");
    },
    null,
    { timeout: 15000 },
  );
  if (!phone) return dialog.getByRole("button", { name: "Cancel" }).click();

  // On a phone a notice sits just above the bar, so nobody has to wait for it to go before they change page.
  await make.click();
  await toast.waitFor();
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  await page.waitForFunction(() => {
    const [notice, bar] = ["[data-sonner-toast]", ".phone-bar"].map((s) => document.querySelector(s)?.getBoundingClientRect());
    return notice && bar && notice.bottom <= bar.top && notice.bottom > bar.top - 40;
  });
  await shot("toast-over-bar-phone");
  await page.getByRole("navigation", { name: "Workspace navigation" }).getByRole("link", { name: "Today" }).click();
  await page.waitForURL(/\/today$/);
};

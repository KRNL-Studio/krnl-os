import assert from "node:assert/strict";

/* No toast covers a button in an open dialog (KOB-118). On a phone a dialog is a bottom sheet with its buttons at
   the bottom, and toasts once lay over them. Settings > Room codes > New code > An agent, then Make agent invite
   with no name raises an error toast while the dialog stays open. Its box must not overlap any button in the
   dialog. On a computer toasts stay bottom right. Run it with and without --phone. */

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
  await page.getByRole("button", { name: "New code" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.waitFor();
  await dialog.getByRole("tab", { name: "An agent" }).click();
  const make = dialog.getByRole("button", { name: "Make agent invite" });

  // Twice, so two toasts stack: the room taken grows with them.
  for (let i = 0; i < 2; i++) {
    await make.click();
    await page.waitForTimeout(150);
  }
  const toast = page
    .locator("[data-sonner-toast]")
    .filter({ hasText: "Name the agent" })
    .first();
  await toast.waitFor();
  await page.waitForTimeout(700);
  await shot(phone ? "toast-over-dialog-phone" : "toast-over-dialog");

  const toasts = await page
    .locator("[data-sonner-toast]")
    .evaluateAll((all) =>
      all
        .filter((t) => t.getAttribute("data-removed") !== "true")
        .map((t) => t.getBoundingClientRect().toJSON()),
    );
  assert.ok(toasts.length >= 1, "a toast shows");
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
    buttons.some((b) => b.name === "Make agent invite"),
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
  if (phone)
    assert.ok(
      box.y < size.height / 2,
      `on a phone toasts sit at the top, not at ${box.y}`,
    );
  else
    assert.ok(
      box.y > size.height / 2 && box.x > size.width / 2,
      `on a computer toasts stay bottom right, not at ${box.x},${box.y}`,
    );

  // The dialog gives the room back once the toasts have gone.
  await page.waitForFunction(
    () => !document.querySelector("[data-sonner-toast]"),
    null,
    { timeout: 15000 },
  );
  await page.waitForTimeout(600);
  const room = await page.evaluate(() =>
    getComputedStyle(document.documentElement)
      .getPropertyValue("--toast-room")
      .trim(),
  );
  assert.ok(!phone || room === "0px", `the room is given back, not ${room}`);
  await dialog.getByRole("button", { name: "Cancel" }).click();
};

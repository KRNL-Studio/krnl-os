// For the rehearsal (rehearse.sh): the legacy app with its writes frozen, as a person sees it. Run by the verify
// skill against an instance rehearse-legacy.mjs restarted frozen:
//
//   node .claude/skills/verify/atlas-verify.mjs run krnl/tools/cutover/frozen-journey.mjs [--dark | --phone]
//
// The issues list still reads. Making an issue is refused with the move's own message, the API refuses a write
// the same way, and after a reload the issue is not there.
const FROZEN = 'KRNL OS is moving to its new server.';

export default async ({ page, url, state, settle, shot, rpc }) => {
  await page.goto(url(state.routes.issues));
  await settle();
  await shot('frozen-reads');

  const title = `Written during the move ${Date.now()}`;
  await page.getByRole('main').getByRole('button', { name: /New issue/ }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByPlaceholder('Issue title').fill(title);
  await dialog.getByRole('button', { name: /Create issue/ }).click();
  // The message is a toast, which slides in (src/shell/AppToaster.tsx): shoot it once it is in place.
  const toast = page.locator('[data-sonner-toast][data-mounted="true"]', { hasText: FROZEN }).first();
  await toast.waitFor();
  await toast.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
  await shot('frozen-write-refused');

  const refused = await rpc('mutation', 'workspaces:create', { name: 'During the move' }).then(
    () => 'it was written',
    (e) => e.message,
  );
  if (!refused.includes('"code":"frozen"')) throw new Error(`a write was not refused as frozen: ${refused}`);

  await page.goto(url(state.routes.issues));
  await settle();
  if ((await page.getByText(title).count()) !== 0) throw new Error('the issue made during the freeze is in the list');
};

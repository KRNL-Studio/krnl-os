// The GitHub dialog (KOB-21). A project with many repositories made it taller than the window, with no way to
// scroll, so Connect and Close sat off screen and a press landed on the backdrop. This local server has no
// GitHub App, so the one answer the dialog needs, github:forProject, is filled in here, in the browser only,
// and so is github:unlinkRepo: it answers as the server does, with the writes that make the list read again.
const REPOS = ['permit', 'permit-private', 'update-pls', 'usage-meter', 'clipbubble', 'overseer', 'overseer-private', 'vaultos', 'vaultos-review'];

export default async ({ page, url, state, settle, shot, rpc }) => {
  const unlinked = new Set();
  let listDeps = [];
  await page.route('**/api/rpc', async (route) => {
    const body = route.request().postDataJSON?.() ?? {};
    const calls = body.calls ?? [];
    if (calls.length === 1 && calls[0].path === 'github:unlinkRepo') {
      unlinked.add(calls[0].args.id);
      await route.fulfill({ json: { results: [{ status: 'success', value: null, writes: listDeps }] } });
      return;
    }
    const response = await route.fetch();
    const answer = await response.json();
    calls.forEach((c, i) => {
      const value = c.path === 'github:forProject' ? answer.results?.[i]?.value : null;
      if (!value) return;
      listDeps = answer.results[i].deps ?? [];
      value.configured = true;
      value.installations = [{ installationId: 1, account: 'rohit3a', accountType: 'User', suspended: false }];
      value.repos = REPOS.map((name, n) => ({
        _id: `repo${n}`, fullName: `rohit3a/${name}`, defaultBranch: 'main', private: false, automation: true,
      })).filter((r) => !unlinked.has(r._id));
    });
    await route.fulfill({ response, json: answer });
  });
  const real = await rpc('query', 'github:forProject', { projectId: state.ids.projectId });
  if (real.configured !== false || real.canManage !== true) throw new Error(`unexpected real answer ${JSON.stringify(real)}`);

  const { width } = page.viewportSize();
  if (width > 600) await page.setViewportSize({ width, height: 700 });
  await page.goto(url(`${state.routes.project}/changelog`));
  await settle();
  await page.getByRole('button', { name: 'GitHub', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'GitHub' });
  await dialog.waitFor();
  await dialog.getByText('rohit3a/vaultos-review').waitFor();
  await settle();

  const box = await dialog.boundingBox();
  const height = page.viewportSize().height;
  if (box.y < 0 || box.y + box.height > height) throw new Error(`the dialog runs off the screen: ${JSON.stringify(box)} in ${height}`);
  const { scrolls } = await dialog.evaluate((d) => ({ scrolls: d.scrollHeight > d.clientHeight }));
  if (!scrolls) throw new Error('nine repositories should need scrolling at this height');
  await shot('github-dialog-top');

  // A real press, from a scrolled dialog: the note and the button are both reachable.
  const connect = dialog.getByRole('button', { name: 'Connect another account' });
  await connect.scrollIntoViewIfNeeded();
  await dialog.getByText(/GitHub asks to let KRNL OS read your code \(Contents\)/).waitFor();
  await shot('github-dialog-scrolled');
  await connect.click();
  await page.getByText('GitHub is not set up here yet').first().waitFor();
  if (!(await dialog.isVisible())) throw new Error('pressing Connect closed the dialog');

  // Disconnect asks inside the GitHub dialog (KOB-166): Escape answers the question and leaves the dialog
  // open, with focus back on the button that asked. Cancel, not Disconnect, takes the focus when it opens.
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.textContent?.trim());
  const disconnect = dialog.getByRole('button', { name: 'Disconnect rohit3a/permit', exact: true });
  await disconnect.scrollIntoViewIfNeeded();
  await disconnect.click();
  const ask = page.getByRole('alertdialog', { name: 'Disconnect rohit3a/permit?' });
  await ask.waitFor();
  await ask.getByText('What it already linked stays.').waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Cancel');
  await page.waitForTimeout(300); // focus moves at once; the question is still fading in
  await shot('github-dialog-disconnect-ask');
  await page.keyboard.press('Escape');
  await ask.waitFor({ state: 'hidden' });
  if (!(await dialog.isVisible())) throw new Error('Escape on the question closed the GitHub dialog too');
  await page.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Disconnect rohit3a/permit');

  // Disconnecting takes the row away; focus stays in the GitHub dialog, on its list of repositories.
  await disconnect.click();
  await ask.waitFor();
  await ask.getByRole('button', { name: 'Disconnect', exact: true }).click();
  await ask.waitFor({ state: 'hidden' });
  await dialog.getByText('rohit3a/permit', { exact: true }).waitFor({ state: 'detached' });
  if (!(await dialog.isVisible())) throw new Error('disconnecting closed the GitHub dialog');
  if (!unlinked.has('repo0')) throw new Error('github:unlinkRepo was not called for rohit3a/permit');
  await page.waitForFunction(() => {
    const list = document.querySelector('[aria-label="Connected repositories"]');
    return !!list && list.contains(document.activeElement);
  }, null, { timeout: 5_000 }).catch(async () => {
    throw new Error(`focus left the repository list after disconnecting: ${await focused()}`);
  });
  await shot('github-dialog-disconnected');

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
};

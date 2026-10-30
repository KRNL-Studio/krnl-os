// The GitHub dialog (KOB-21). A project with many repositories made it taller than the window, with no way to
// scroll, so Connect and Close sat off screen and a press landed on the backdrop. This local server has no
// GitHub App, so the one answer the dialog needs, github:forProject, is filled in here, in the browser only.
const REPOS = ['permit', 'permit-private', 'update-pls', 'usage-meter', 'clipbubble', 'overseer', 'overseer-private', 'vaultos', 'vaultos-review'];

export default async ({ page, url, state, settle, shot, rpc }) => {
  await page.route('**/api/rpc', async (route) => {
    const body = route.request().postDataJSON?.() ?? {};
    const response = await route.fetch();
    const answer = await response.json();
    (body.calls ?? []).forEach((c, i) => {
      const value = c.path === 'github:forProject' ? answer.results?.[i]?.value : null;
      if (!value) return;
      value.configured = true;
      value.installations = [{ installationId: 1, account: 'rohit3a', accountType: 'User', suspended: false }];
      value.repos = REPOS.map((name, n) => ({
        _id: `repo${n}`, fullName: `rohit3a/${name}`, defaultBranch: 'main', private: false, automation: true,
      }));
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

  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
};

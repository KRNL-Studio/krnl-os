import assert from 'node:assert/strict';

// Run on desktop. The last step narrows the same window to check the phone's bar.
export default async ({ page, state, url, rpc }) => {
  // A phone has no sidebar. Exercise the same desktop checks before switching to the phone bar.
  if (page.viewportSize().width < 768) await page.setViewportSize({ width: 1365, height: 900 });
  const keys = (key) => page.keyboard.press(key);
  const focused = (selector) => page.waitForFunction((s) => document.activeElement?.matches(s), selector);
  await page.goto(url(state.routes.issues));
  await page.getByRole('group', { name: 'Issues' }).locator('[data-issue]').first().waitFor();
  const layoutId = () => page.locator('html').getAttribute('data-layout');
  const initial = await layoutId();
  assert.equal(initial, 'rail');
  await keys('ArrowDown');
  await focused('[data-issue] a');
  await keys('Enter');
  await focused('.issue-sheet h1');
  await keys('Escape');
  await focused('[data-issue] a');
  // The number of a tab on the project's cover opens it.
  await keys('3');
  await page.waitForURL(/\/chat/);
  await keys('g');
  await keys('i');
  await page.getByRole('heading', { name: /^Nothing needs you/ }).waitFor();

  // The sidebar opens to words under a resting pointer and for the keyboard, and folds again.
  const rail = page.getByRole('navigation', { name: 'Workspace navigation' });
  const words = (open) => page.waitForFunction((want) => document.querySelector('[data-slot=rail]').hasAttribute('data-over') === want, open);
  // A pointer that was there while the app loaded has not come to rest on it, so it comes from outside.
  await page.mouse.move(900, 500);
  await rail.getByRole('link', { name: 'Docs' }).hover();
  await words(true);
  await page.mouse.move(900, 500);
  await words(false);
  // The key opens it, and not the focus alone (Rail.tsx).
  await rail.getByRole('link', { name: 'Issues', exact: true }).focus();
  await keys('Tab');
  await words(true);
  await keys('Escape');
  await words(false);
  // An issue dropped on its project leaves its folder.
  const issues = () => rpc('query', 'issues:list', { projectId: state.ids.projectId });
  const { issue } = (await issues()).rows.find((r) => r.key === 'LAU-1');
  const folderId = await rpc('mutation', 'folders:create', { projectId: state.ids.projectId, name: 'Printing' });
  await rpc('mutation', 'folders:file', { kind: 'issue', id: issue._id, folderId });
  await page.goto(url(state.routes.issues));
  const row = page.locator(`[data-issue="${issue._id}"]`);
  await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/api/rpc') && r.request().postData()?.includes('"folders:file"') && r.ok(), { timeout: 10_000 }),
    row.dragTo(rail.getByRole('link', { name: 'Launch', exact: true })),
  ]);
  assert.ok(!(await issues()).rows.find((r) => r.issue._id === issue._id).issue.folderId, 'the issue is still in its folder');
  await rpc('mutation', 'folders:remove', { folderId });
  await page.mouse.move(900, 500);
  await words(false);
  // All projects is one step away, and lists what the sidebar has.
  await rail.getByRole('link', { name: 'All projects' }).click();
  await page.getByRole('heading', { level: 1, name: 'Projects' }).waitFor();
  await page.getByRole('main').getByRole('link', { name: /^Launch/ }).waitFor();

  await page.goto(url(state.routes.settings + '/appearance'));
  const layout = page.getByRole('radiogroup', { name: 'Layout' });
  const tune = async () => {
    await page.getByRole('main').getByRole('button', { name: 'Make it yours' }).click();
    await layout.waitFor();
  };
  await tune();
  for (const name of ['Tree', 'Path', 'Rail']) {
    const id = name.toLowerCase();
    await layout.getByText(name, { exact: true }).click();
    await page.waitForFunction((next) => document.documentElement.dataset.layout === next, id);
    assert.equal(await layoutId(), id);
    await page.reload();
    await tune();
    assert.equal(await layoutId(), id);
  }
  await keys('Escape');
  await layout.waitFor({ state: 'hidden' });

  await page.setViewportSize({ width: 390, height: 844 });
  const bar = page.locator('.phone-bar');
  await bar.getByRole('link', { name: 'Projects' }).click();
  await page.getByRole('list', { name: 'More places' }).getByRole('link', { name: 'Settings' }).waitFor();
  await bar.getByRole('link', { name: /^Inbox/ }).click();
  await page.getByRole('main').getByRole('heading', { name: /^Nothing needs you/ }).waitFor();
};

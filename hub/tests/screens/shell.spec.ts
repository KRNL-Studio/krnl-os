import { expect, settle, shot, test } from './app';

test('the sidebar opens each main screen', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.inbox));
  await settle(page);
  const sidebar = page.getByRole('navigation', { name: 'Sidebar' });
  for (const [link, heading] of [
    ['My issues', 'My issues'],
    ['Knowledge', 'Knowledge'],
    ['Agents', 'Agents'],
    ['Inbox', 'Inbox'],
  ] as const) {
    await sidebar.getByRole('link', { name: new RegExp(`^${link}\\b`) }).click();
    await expect(page.getByRole('heading', { level: 1, name: heading, exact: true })).toBeVisible();
  }
  // The projects list and Settings sit below the main links.
  await page.getByRole('link', { name: 'Launch', exact: true }).first().click();
  await expect(page.getByRole('heading', { level: 1, name: 'Launch', exact: true })).toBeVisible();
  // The sidebar's Settings is an icon button that is a link underneath (Shell.tsx): found by either role.
  await page
    .getByRole('button', { name: 'Settings', exact: true })
    .or(page.getByRole('link', { name: 'Settings', exact: true }))
    .first()
    .click();
  await expect(page.getByRole('heading', { level: 1, name: 'Settings', exact: true })).toBeVisible();
  await shot(page, testInfo, 'settings');
});

test('the project pages open its overview, issues, chat, knowledge and boards', async ({ page, app }, testInfo) => {
  await page.goto(app.url(app.routes.project));
  await settle(page);
  await expect(page.getByRole('heading', { level: 2, name: 'Open issues' })).toBeVisible();
  await shot(page, testInfo, 'project');
  const pages = page.getByRole('navigation', { name: 'Project pages' });
  await pages.getByRole('link', { name: 'Issues', exact: true }).click();
  await expect(page.getByRole('row').filter({ hasText: app.ids.issueKey }).first()).toBeVisible();
  // The Chat tab opens the project's own chat, whose box is named after the project.
  await pages.getByRole('link', { name: 'Chat', exact: true }).click();
  await expect(page.getByRole('textbox', { name: 'Message Launch' })).toBeVisible();
  await pages.getByRole('link', { name: 'Knowledge', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Launch plan' }).first()).toBeVisible();
  await pages.getByRole('link', { name: 'Boards', exact: true }).click();
  await expect(page.getByRole('link', { name: 'Launch map' })).toBeVisible();
});

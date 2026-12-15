import { expect, settle, shot, test } from './app';

test('an issue made in the New issue dialog shows in the list, and its status changes from the row', async ({
  page,
  app,
}, testInfo) => {
  await page.goto(app.url(app.routes.issues));
  await settle(page);
  await expect(
    page.getByRole('row').filter({ hasText: app.ids.issueKey }).filter({ hasText: 'Write the launch checklist' }),
  ).toBeVisible();

  const title = `Book the venue (${app.stamp})`;
  await page
    .getByRole('main')
    .getByRole('button', { name: /^New issue/ })
    .click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByPlaceholder('Issue title').fill(title);
  await dialog.getByRole('button', { name: /^Create issue/ }).click();
  await expect(dialog).toBeHidden();

  const row = page.getByRole('row').filter({ hasText: title });
  await expect(row).toBeVisible();
  await row.getByRole('button', { name: 'Status: Todo. Change status' }).click();
  await page.getByRole('menuitem', { name: /^In progress/ }).click();
  await expect(row.getByRole('button', { name: 'Status: In progress. Change status' })).toBeVisible();
  await shot(page, testInfo, 'issues');

  const { rows } = (await app.rpc('query', 'issues:list', { projectId: app.ids.projectId })) as {
    rows: { issue: { _id: string; title: string } }[];
  };
  const made = rows.find((r) => r.issue.title === title);
  expect(made, 'the new issue is saved').toBeTruthy();
  await expect
    .poll(async () => (await app.rpc('query', 'issues:get', { issueId: made!.issue._id })).issue.status)
    .toBe('in_progress');
});

test('an issue page shows its key, properties and a comment box', async ({ page, app }, testInfo) => {
  await page.goto(app.url(`${app.routes.issues}/${app.ids.issueId}`));
  await settle(page);
  await expect(page.getByText(app.ids.issueKey).first()).toBeVisible();
  await expect(page.getByLabel('Title', { exact: true })).toHaveValue('Write the launch checklist');
  await expect(page.getByRole('button', { name: 'Priority: High. Change priority' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Activity' })).toBeVisible();
  await expect(page.getByRole('textbox', { name: 'Leave a comment' })).toBeVisible();
  await shot(page, testInfo, 'issue');
});

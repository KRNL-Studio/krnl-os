import { type App, expect, settle, shot, test } from './app';

/** The issues of a project of its own. A list draws only the rows in view, and in Launch the other tests' issues push a new one out of it. */
async function ownList(app: App) {
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: 'Prints' });
  return { projectId, route: `/w/${workspaceId}/p/${projectId}/issues` };
}

for (const colorScheme of ['light', 'dark'] as const)
  test(`the words on New issue can be read while the pointer is on it, in ${colorScheme}`, async ({ page, app }) => {
    await page.emulateMedia({ colorScheme, reducedMotion: 'reduce' });
    await page.goto(app.url((await ownList(app)).route));
    await settle(page);
    const button = page.getByRole('main').getByRole('button', { name: 'New issue', exact: true });
    await button.hover();
    // Four and a half to one, as WCAG counts it, on whatever colour the button has now.
    await expect
      .poll(() =>
        button.evaluate((el) => {
          const pen = document.createElement('canvas').getContext('2d')!;
          const light = (colour: string) => {
            pen.fillStyle = colour;
            pen.fillRect(0, 0, 1, 1);
            const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].map((v) => {
              const part = v / 255;
              return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4;
            });
            return 0.2126 * r + 0.7152 * g + 0.0722 * b + 0.05;
          };
          const { color, backgroundColor } = getComputedStyle(el);
          const [words, ground] = [light(color), light(backgroundColor)];
          return Math.max(words, ground) / Math.min(words, ground);
        }),
      )
      .toBeGreaterThan(4.5);
  });

test('an issue made in the New issue dialog shows in the list, and its status changes from the row', async ({
  page,
  app,
}, testInfo) => {
  const { projectId, route } = await ownList(app);
  await app.rpc('mutation', 'issues:create', { projectId, title: 'Write the launch checklist' });
  await page.goto(app.url(route));
  await settle(page);
  const list = page.getByRole('group', { name: 'Issues' });
  const rowOf = (words: string) => list.getByRole('listitem').filter({ hasText: words });
  await expect(rowOf('Write the launch checklist')).toBeVisible();

  const title = `Book the venue (${app.stamp})`;
  await page.getByRole('main').getByRole('button', { name: 'New issue', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByPlaceholder('Issue title').fill(title);
  await dialog.getByRole('button', { name: /^Create issue/ }).click();
  await expect(dialog).toBeHidden();

  const row = rowOf(title);
  // What a row can do shows when the pointer is on it.
  await row.hover();
  await row.getByRole('button', { name: 'Status: To do. Change status' }).click();
  await page.getByRole('menuitem', { name: /^In progress/ }).click();
  await expect(list.getByRole('region', { name: 'In progress' }).getByRole('link', { name: title })).toBeVisible();
  await shot(page, testInfo, 'issues');

  const { rows } = (await app.rpc('query', 'issues:list', { projectId })) as {
    rows: { issue: { _id: string; title: string } }[];
  };
  const made = rows.find((r) => r.issue.title === title);
  expect(made, 'the new issue is saved').toBeTruthy();
  await expect
    .poll(async () => (await app.rpc('query', 'issues:get', { issueId: made!.issue._id })).issue.status)
    .toBe('in_progress');
});

test('an issue opens over the list, with its sentence and a comment box, and closes back to its row', async ({ page, app }, testInfo) => {
  // A direct link has the list behind it.
  await page.goto(app.url(`${app.routes.issues}/${app.ids.issueId}`));
  await settle(page);
  const link = page.getByRole('group', { name: 'Issues' }).getByRole('link', { name: 'Write the launch checklist' });
  await expect(link).toHaveAttribute('aria-current', 'true');
  const issue = page.getByRole('region', { name: 'Issue', exact: true });
  await expect(issue.getByText(app.ids.issueKey)).toBeVisible();
  await expect(issue.getByLabel('Title', { exact: true })).toHaveValue('Write the launch checklist');
  await expect(issue.getByRole('button', { name: 'Priority: High. Change priority' })).toBeVisible();
  await expect(issue.getByRole('region', { name: 'Activity' })).toBeVisible();
  await expect(issue.getByRole('textbox', { name: 'Say something, or ask an AI' })).toBeVisible();
  await shot(page, testInfo, 'issue');
  await page.keyboard.press('Escape');
  await expect(issue).toBeHidden();
  await expect(link).toBeFocused();
});

test('a description being written is still there after the issue closes, after another one and after a reload', async ({ page, app }, testInfo) => {
  const { projectId, route } = await ownList(app);
  const make = async (title: string) =>
    (await app.rpc('mutation', 'issues:create', { projectId, title, status: 'todo', priority: 1 })) as { id: string };
  const { id } = await make(`Book the hall ${app.stamp}`);
  await make(`Order the chairs ${app.stamp}`);
  const issue = page.getByRole('region', { name: 'Issue', exact: true });
  const words = issue.getByRole('textbox', { name: 'Description (Markdown)' });
  const list = page.getByRole('group', { name: 'Issues' });
  await page.goto(app.url(`${route}/${id}`));
  await issue.getByRole('button', { name: 'Add a description' }).click();
  await words.fill('The caretaker needs a week.');
  await issue.getByRole('button', { name: 'Close issue' }).click();
  await expect(issue).toBeHidden();

  await list.getByRole('link', { name: `Book the hall ${app.stamp}` }).click();
  await expect(words).toHaveValue('The caretaker needs a week.');
  await shot(page, testInfo, 'issue-description-kept');
  // The focus stays off the words, so the list's own keys do not type into them.
  await expect(words).not.toBeFocused();
  // Its far end is under the open issue.
  await list.getByRole('link', { name: `Order the chairs ${app.stamp}` }).click({ position: { x: 8, y: 8 } });
  await expect(issue.getByLabel('Title', { exact: true })).toHaveValue(`Order the chairs ${app.stamp}`);
  await expect(words).toHaveCount(0);
  await page.goto(app.url(`${route}/${id}`));
  await expect(words).toHaveValue('The caretaker needs a week.');

  await issue.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(words).toHaveCount(0);
  await expect(issue.getByText('The caretaker needs a week.')).toBeVisible();
  expect((await app.rpc('query', 'issues:get', { issueId: id })).issue.description).toBe('The caretaker needs a week.');
  await page.reload();
  await expect(issue.getByText('The caretaker needs a week.')).toBeVisible();
  await expect(words).toHaveCount(0);

  // Someone else saves first. The refusal says to copy and reload, so the reload shows their version.
  await issue.getByRole('button', { name: 'More actions' }).click();
  await page.getByRole('menuitem', { name: 'Edit description' }).click();
  await words.fill('Mine');
  await app.rpc('mutation', 'issues:update', { issueId: id, description: 'Theirs' });
  await issue.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Copy your text, reload')).toBeVisible();
  await expect(words).toHaveValue('Mine');
  await page.reload();
  await expect(issue.getByText('Theirs')).toBeVisible();
  await expect(words).toHaveCount(0);
});

test('issues with the same title have distinct link and tick box names, in the list and on the board', async ({ page, app }) => {
  const title = `Order prints (${app.stamp})`;
  const { projectId, route } = await ownList(app);
  const args = { projectId, title, status: 'in_progress', priority: 1 };
  await app.rpc('mutation', 'issues:create', args);
  await app.rpc('mutation', 'issues:create', args);
  await page.goto(app.url(route));
  for (const items of ['[data-issue]', '[data-card]']) {
    if (items === '[data-card]') await page.getByRole('radio', { name: 'Board', exact: true }).click();
    const issues = page.locator(items).filter({ hasText: title });
    await expect(issues).toHaveCount(2);
    for (const issue of await issues.all()) {
      await issue.hover();
      const key = await issue.locator('.issue-key').innerText();
      await expect(issue.getByRole('link')).toHaveAccessibleName(`${title} ${key}`);
      await expect(issue.getByRole('checkbox')).toHaveAccessibleName(`Select ${key}`);
    }
  }
});

test('a project whose issues all wait for triage says so, and leads to them', async ({ page, app }, testInfo) => {
  const { workspaceId } = app.ids;
  const projectId = await app.rpc('mutation', 'projects:create', { workspaceId, name: `Fair ${app.stamp}` });
  const title = `Price the stands ${app.stamp}`;
  await app.rpc('mutation', 'issues:create', { projectId, title, status: 'triage' });
  const root = app.url(`/w/${workspaceId}/p/${projectId}`);
  const waiting = page.getByRole('main').getByText('1 waiting for triage');
  await page.goto(`${root}/issues`);
  await expect(waiting).toBeVisible();
  await expect(page.getByText('No issues yet')).toHaveCount(0);
  await shot(page, testInfo, 'issues-only-triage');
  await page.goto(root);
  await expect(page.getByText('Nothing open.')).toHaveCount(0);
  await waiting.click();
  await expect(page.getByRole('main').getByRole('link', { name: title })).toBeVisible();
});
